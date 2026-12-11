// @test-inputs: ../../../server.js ../../../lib/idle-notify.js ../../../lib/session-standup.js ../../../public/js/app/approvals-ui.js ../../../public/js/session-phase.js ../../../public/m/app.js
'use strict';
const S = require('../state');
const pauthorityFor = require('../parts/01-authority-for');
const assert = require('node:assert');


S.describe('buildSessionStandupSnapshot', () => {
  S.it('routes quiet terminal failures to Needs You before reviewable worktrees', () => {
    const snapshot = S.buildSessionStandupSnapshot({
      now: S.NOW,
      sessions: [
        {
          id: 'cursor-failed', terminalLive: true,
          agentType: 'cursor',
          label: 'agent',
          standupStatus: 'idle',
          createdAt: S.NOW - 60_000,
          lastActivity: S.NOW - 30_000,
          worktreeStatus: { branch: 'agent', needsAttention: true, dirtyFiles: 3 },
          attention: {
            severity: 'failure',
            recommendation: 'The Cursor terminal failed after max retries.',
            evidence: ['Failed to run step, exceeded max retries'],
            confidence: 'medium',
          },
        },
      ],
    });

    const card = snapshot.sessions[0];
    assert.strictEqual(card.id, 'cursor-failed');
    assert.strictEqual(card.status, 'idle');
    // The attention verdict never changes the lane or bucket and is not emitted as a card field.
    assert.strictEqual(card.lane, 'ready_review');
    assert.strictEqual(card.bucket, 'recent');
    assert.strictEqual('flag' in card, false);
    assert.match(card.evidence.join(' '), /max retries/i);
  });

  S.it('builds lane counts and joins summary/status by ctm or agent id', () => {
    const snapshot = S.buildSessionStandupSnapshot({
      now: S.NOW,
      sessions: [
        { id: 'ctm-a', terminalLive: true, agentSessionId: 'agent-a', label: 'A', standupStatus: 'waiting', lastActivity: S.NOW - 1_000 },
        { id: 'ctm-b', terminalLive: true, agentSessionId: 'agent-b', label: 'B', lastActivity: S.NOW - 2_000 },
        { id: 'ctm-c', terminalLive: true, agentSessionId: 'agent-c', label: 'C', standupStatus: 'running', lastActivity: S.NOW - 3_000 },
      ],
      statuses: [
        { sessionId: 'agent-a', ctmSessionId: 'ctm-a', status: 'waiting' },
        { sessionId: 'agent-c', ctmSessionId: 'ctm-c', status: 'running' },
      ],
      summaries: [
        {
          sessionId: 'agent-b',
          ctmSessionId: 'ctm-b',
          summary: 'Implemented the fix and all work done',
          progress: { summary: 'Verified the fix and tests passed' },
        },
      ],
    });

    assert.strictEqual(snapshot.counts.total, 3);
    assert.strictEqual(snapshot.counts.needs_user, 1);
    assert.strictEqual(snapshot.counts.ready_review, 1);
    assert.strictEqual(snapshot.counts.running, 1);
    assert.strictEqual(snapshot.counts.continue_later, 0);
    assert.deepStrictEqual(snapshot.bucketCounts, { running: 1, needs_you: 1, recent: 1, inactive: 0 });
    assert.deepStrictEqual(snapshot.lanes.map(lane => lane.id), [
      'running',
      'ready_review',
      'needs_user',
      'continue_later',
    ]);
    assert.strictEqual(snapshot.lanes[0].sessions[0].id, 'ctm-c');
    assert.strictEqual(snapshot.lanes[1].sessions[0].id, 'ctm-b');
    assert.strictEqual(snapshot.lanes[2].sessions[0].id, 'ctm-a');
  });

  S.it('orders Needs You by visible action freshness while activity lanes use latest agent output', () => {
    const stableSessions = (lastActivityBase) => [
      { id: 'needs-older-output', label: 'needs older output', standupStatus: 'waiting_input', waitingForInput: true, waitingReason: 'approval', waitingForInputAt: lastActivityBase + 8_000, createdAt: S.NOW - 80_000, lastActivity: lastActivityBase + 8_000 },
      { id: 'needs-newer-output', label: 'needs newer output', standupStatus: 'waiting_input', waitingForInput: true, waitingReason: 'approval', waitingForInputAt: lastActivityBase + 1_000, createdAt: S.NOW - 70_000, lastActivity: lastActivityBase + 1_000 },
      { id: 'review-older-output', label: 'review older output', standupStatus: 'idle', createdAt: S.NOW - 60_000, lastActivity: lastActivityBase + 6_000, worktreeStatus: { needsAttention: true } },
      { id: 'review-newer-output', label: 'review newer output', standupStatus: 'idle', createdAt: S.NOW - 50_000, lastActivity: lastActivityBase + 2_000, worktreeStatus: { needsAttention: true } },
      { id: 'running-older-output', label: 'running older output', standupStatus: 'running', createdAt: S.NOW - 40_000, lastActivity: lastActivityBase + 4_000 },
      { id: 'running-newer-output', label: 'running newer output', standupStatus: 'running', createdAt: S.NOW - 30_000, lastActivity: lastActivityBase + 3_000 },
      { id: 'idle-older-output', label: 'idle older output', standupStatus: 'idle', createdAt: S.NOW - 20_000, lastActivity: lastActivityBase + 7_000 },
      { id: 'idle-newer-output', label: 'idle newer output', standupStatus: 'idle', createdAt: S.NOW - 10_000, lastActivity: lastActivityBase + 5_000 },
    ];
    const summaries = [
      { ctmSessionId: 'needs-older-output', progress: { updatedAt: S.NOW - 40_000, summary: 'Older agent output.' } },
      { ctmSessionId: 'needs-newer-output', progress: { updatedAt: S.NOW - 10_000, summary: 'Newer agent output.' } },
      { ctmSessionId: 'review-older-output', progress: { updatedAt: S.NOW - 45_000, summary: 'Older review output.' } },
      { ctmSessionId: 'review-newer-output', progress: { updatedAt: S.NOW - 15_000, summary: 'Newer review output.' } },
      { ctmSessionId: 'running-older-output', progress: { updatedAt: S.NOW - 50_000, summary: 'Older running output.' } },
      { ctmSessionId: 'running-newer-output', progress: { updatedAt: S.NOW - 20_000, summary: 'Newer running output.' } },
      { ctmSessionId: 'idle-older-output', progress: { updatedAt: S.NOW - 55_000, summary: 'Older idle output.' } },
      { ctmSessionId: 'idle-newer-output', progress: { updatedAt: S.NOW - 25_000, summary: 'Newer idle output.' } },
    ];
    const first = S.buildSessionStandupSnapshot({
      now: S.NOW,
      sessions: stableSessions(S.NOW - 100_000),
      summaries,
    });
    const afterRefresh = S.buildSessionStandupSnapshot({
      now: S.NOW + 5_000,
      sessions: stableSessions(S.NOW - 80_000),
      summaries,
    });
    const laneIds = (snapshot, laneId) => snapshot.lanes.find(lane => lane.id === laneId).sessions.map(card => card.id);

    assert.deepStrictEqual(laneIds(first, 'needs_user'), ['needs-older-output', 'needs-newer-output']);
    assert.deepStrictEqual(laneIds(first, 'ready_review'), ['review-newer-output', 'review-older-output']);
    assert.deepStrictEqual(laneIds(first, 'running'), ['running-newer-output', 'running-older-output']);
    assert.deepStrictEqual(laneIds(first, 'continue_later'), ['idle-newer-output', 'idle-older-output']);
    assert.deepStrictEqual(laneIds(afterRefresh, 'needs_user'), ['needs-older-output', 'needs-newer-output']);
    assert.deepStrictEqual(laneIds(afterRefresh, 'ready_review'), ['review-newer-output', 'review-older-output']);
    assert.deepStrictEqual(laneIds(afterRefresh, 'running'), ['running-newer-output', 'running-older-output']);
    assert.deepStrictEqual(laneIds(afterRefresh, 'continue_later'), ['idle-newer-output', 'idle-older-output']);
  });

  S.it('keeps stale waiting sessions below fresh Needs You prompts even after recent agent output', () => {
    const snapshot = S.buildSessionStandupSnapshot({
      now: S.NOW,
      sessions: [
        {
          id: 'stale-approval',
          label: 'stale approval',
          standupStatus: 'waiting_input',
          waitingForInput: true,
          waitingReason: 'approval',
          createdAt: S.NOW - 12 * 24 * 60 * 60_000,
          waitingForInputAt: S.NOW - 12 * 24 * 60 * 60_000,
          lastActivity: S.NOW - 12 * 24 * 60 * 60_000,
          lastAgentOutputAt: S.NOW - 60_000,
          agentType: 'claude',
        },
        {
          id: 'fresh-approval',
          label: 'fresh approval',
          standupStatus: 'waiting_input',
          waitingForInput: true,
          waitingReason: 'approval',
          createdAt: S.NOW - 5 * 60_000,
          waitingForInputAt: S.NOW - 5 * 60_000,
          lastActivity: S.NOW - 5 * 60_000,
          lastAgentOutputAt: S.NOW - 5 * 60_000,
          agentType: 'claude',
        },
      ],
      summaries: [
        { ctmSessionId: 'stale-approval', progress: { updatedAt: S.NOW - 30_000, summary: 'Background projection refreshed recently.' } },
      ],
    });

    const needsIds = snapshot.lanes.find(lane => lane.id === 'needs_user').sessions.map(card => card.id);
    assert.deepStrictEqual(needsIds, ['fresh-approval', 'stale-approval']);
  });
});

S.describe('card title', () => {
  S.it('drops tag-shaped spans from the prompt before taking the first line', () => {
    const card = S.classifySessionStandup({ id: 't-tag' }, {
      summary: { displayPrompt: '<local-command-stdout>x</local-command-stdout> hello' },
    }, S.NOW);
    assert.equal(card.title, 'hello');
  });

  S.it('prefers the session label over an implementation-worker prompt', () => {
    const card = S.classifySessionStandup({ id: 't-label', label: 'standup feed' }, {
      summary: { displayPrompt: 'You are an implementation worker. Read the brief at /tmp/brief.md first.' },
    }, S.NOW);
    assert.equal(card.title, 'standup feed');
  });

  S.it('leaves a plain `<` comparison unchanged', () => {
    const card = S.classifySessionStandup({ id: 't-lt' }, { summary: { displayPrompt: 'if a < b then' } }, S.NOW);
    assert.equal(card.title, 'if a < b then');
  });

  S.it('skips a prompt that is only tag spans and uses the first non-empty line of the next one', () => {
    const { cardTitleText } = require('../../../lib/session-standup');
    assert.equal(cardTitleText('', ['<system-reminder>only this</system-reminder>', '\n\nsecond line\nthird'], 'id'), 'second line');
    assert.equal(cardTitleText('', ['<command-name>/x</command-name> and </command-name> stray'], 'id'), 'and  stray'.replace(/\s+/g, ' '));
  });
});

// ---- folded from session-home-buckets.test.js (own scope; its own imports and helpers) ----
(function sessionHomeBucketsTests() {
  const test = require('node:test');
  const assert = require('node:assert');
  const SessionPhase = require('../../../public/js/session-phase.js');
  const HB = require('../../../public/js/session-home-buckets.js');

  const NOW = Date.parse('2026-10-03T12:00:00Z');
  const H = 60 * 60 * 1000;
  const STATUSES = ['running', 'resuming', 'waiting_input', 'stalled', 'idle', 'unknown', 'exited'];
  // Columns: live 1h, live 72h, deferred 1h (recent), deferred 72h, parked 1h, parked 72h.
  const COLS = [['live', 1], ['live', 72], ['deferred', 1], ['deferred', 72], ['parked', 1], ['parked', 72]];
  const TABLE = {
    running: ['running', 'running', 'recent', 'inactive', 'inactive', 'inactive'],
    resuming: ['running', 'running', 'running', 'running', 'running', 'running'],
    waiting_input: ['needs_you', 'needs_you', 'recent', 'inactive', 'inactive', 'inactive'],
    stalled: ['needs_you', 'needs_you', 'recent', 'inactive', 'inactive', 'inactive'],
    idle: ['recent', 'inactive', 'recent', 'inactive', 'inactive', 'inactive'],
    unknown: ['recent', 'inactive', 'recent', 'inactive', 'inactive', 'inactive'],
    exited: ['inactive', 'inactive', 'inactive', 'inactive', 'inactive', 'inactive'],
  };

  function row(status, lifecycleState, ageMs, extra = {}) {
    return { status, lifecycleState, terminalLive: lifecycleState === 'live', lastActivity: new Date(NOW - ageMs).toISOString(), title: 't', ...extra };
  }

  test('each aliased wire status renders a phase and normalises into the matrix list', () => {
    // needs_you / waiting are aliases of waiting_input on the wire.
    const aliases = { needs_you: 'waiting_input', waiting: 'waiting_input' };
    const known = ['running', 'waiting_input', 'needs_you', 'waiting', 'stalled', 'idle', 'unknown', 'resuming', 'exited'];
    for (const s of known) {
      const normal = aliases[s] || s;
      assert.ok(STATUSES.includes(normal), `status ${s} missing from the matrix`);
      assert.notStrictEqual(SessionPhase.renderFromRow({ status: s }, NOW).phase, undefined);
    }
  });

  test('matrix: 7 statuses x 6 lifecycle/age columns (42 rows) match the bucket table and SessionPhase', () => {
    let n = 0;
    for (const status of STATUSES) {
      COLS.forEach(([lifecycle, hours], col) => {
        const r = row(status, lifecycle, hours * H);
        const got = HB.bucketForRow(r, NOW);
        assert.strictEqual(got.bucket, TABLE[status][col], `${status}/${lifecycle}/${hours}h`);
        assert.strictEqual(got.rank, HB.BUCKETS.indexOf(got.bucket));
        const phase = SessionPhase.renderFromRow(r, NOW);
        assert.strictEqual(got.cls, phase.cls);
        assert.strictEqual(got.label, phase.label);
        assert.notStrictEqual(got.cls, 'stale');
        n += 1;
      });
    }
    assert.strictEqual(n, 42);
  });

  test('every SessionPhase wire status is in the matrix list (a new status fails here)', () => {
    const src = require('fs').readFileSync(S.__require.resolve('../public/js/session-phase.js'), 'utf8');
    const block = src.match(/const WIRE_STATUS_TO_PHASE = \{([\s\S]*?)\};/)[1];
    const keys = [...block.matchAll(/^\s*(\w+):/gm)].map((m) => m[1]);
    const aliases = { needs_you: 'waiting_input', waiting: 'waiting_input' };
    const normalised = [...new Set(keys.map((k) => aliases[k] || k))].sort();
    assert.deepStrictEqual(normalised, [...STATUSES].sort());
  });

  test('waking lifecycle, restoreDeferred and terminalLive=false', () => {
    assert.strictEqual(HB.bucketForRow({ status: 'idle', lifecycleState: 'waking' }, NOW).bucket, 'running');
    assert.strictEqual(HB.bucketForRow(row('idle', 'live', H, { restoreDeferred: true }), NOW).bucket, 'recent');
    assert.strictEqual(HB.bucketForRow(row('idle', 'live', 7 * H, { restoreDeferred: true }), NOW).bucket, 'inactive');
    assert.strictEqual(HB.bucketForRow(row('running', 'live', H, { terminalLive: false }), NOW).bucket, 'inactive');
    assert.strictEqual(HB.bucketForRow({ status: 'idle', lastActivity: null }, NOW).bucket, 'inactive');
    assert.strictEqual(HB.bucketForRow({ status: 'idle', lastActivity: NOW - H }, NOW).bucket, 'recent');
    assert.strictEqual(HB.bucketForRow(row('idle', 'live', 3 * H), NOW, { inactiveAfterMs: 2 * H }).bucket, 'inactive');
  });

  test('a deferred session active within 6 h is recent; parked and exited stay inactive', () => {
    assert.strictEqual(HB.DEFERRED_RECENT_MS, 6 * H);
    assert.strictEqual(HB.bucketForRow(row('idle', 'deferred', 5 * H), NOW).bucket, 'recent');
    assert.strictEqual(HB.bucketForRow(row('idle', 'deferred', 7 * H), NOW).bucket, 'inactive');
    assert.strictEqual(HB.bucketForRow(row('idle', 'parked', H), NOW).bucket, 'inactive');
    assert.strictEqual(HB.bucketForRow(row('exited', 'deferred', H), NOW).bucket, 'inactive');
    assert.strictEqual(HB.bucketForRow(row('idle', 'exited', H, { restoreDeferred: true }), NOW).bucket, 'inactive');
    assert.strictEqual(HB.bucketForRow(row('idle', 'deferred', H, { lastActivity: null }), NOW).bucket, 'inactive');
    assert.strictEqual(HB.bucketForRow(row('idle', 'deferred', 5 * H), NOW, { deferredRecentMs: 2 * H }).bucket, 'inactive');
    assert.strictEqual(HB.bucketForRow(row('idle', 'deferred', 7 * H), NOW, { deferredRecentMs: 8 * H }).bucket, 'recent');
  });

  test('attentionDismissedActive moves a needs-you verdict to recent', () => {
    for (const status of ['waiting_input', 'waiting', 'needs_you', 'stalled']) {
      const r = row(status, 'live', H, { attentionDismissedActive: true });
      assert.strictEqual(HB.bucketForRow(r, NOW).bucket, 'recent', status);
      assert.strictEqual(HB.bucketForRow({ ...r, attentionDismissedActive: false }, NOW).bucket, 'needs_you', status);
    }
  });

  test('compareWithinBucket orders each bucket and breaks ties by title', () => {
    const iso = (ms) => new Date(NOW - ms).toISOString();
    const sort = (bucket, rows) => rows.slice().sort((a, b) => HB.compareWithinBucket(bucket, a, b)).map((r) => r.title);
    assert.deepStrictEqual(sort('running', [
      { title: 'a', lastAgentOutputAt: iso(5000), lastActivity: iso(1) },
      { title: 'b', lastAgentOutputAt: iso(1000), lastActivity: iso(9000) },
      { title: 'c', lastAgentOutputAt: iso(5000), lastActivity: iso(100) },
    ]), ['b', 'a', 'c']);
    assert.deepStrictEqual(sort('needs_you', [
      { title: 'old', waitingForInputAt: iso(9000), lastActivity: iso(1) },
      { title: 'new', waitingForInputAt: iso(1000), lastActivity: iso(9000) },
      { title: 'tieNewerActivity', waitingForInputAt: iso(9000), lastActivity: iso(0) },
    ]), ['new', 'tieNewerActivity', 'old']);
    for (const bucket of ['recent', 'inactive']) {
      assert.deepStrictEqual(sort(bucket, [
        { title: 'z', lastActivity: iso(5000) },
        { title: 'y', lastActivity: iso(1000) },
        { title: 'x', lastActivity: iso(5000) },
      ]), ['y', 'x', 'z']);
    }
  });

  test('countBuckets tallies every bucket', () => {
    const rows = [
      row('running', 'live', H), row('resuming', 'deferred', H),
      row('waiting_input', 'live', H), row('idle', 'live', H), row('idle', 'live', 72 * H), row('exited', 'live', H),
      row('idle', 'deferred', H), row('idle', 'deferred', 72 * H),
    ];
    assert.deepStrictEqual(HB.countBuckets(rows, NOW), { running: 2, needs_you: 1, recent: 2, inactive: 3 });
    assert.deepStrictEqual(HB.countBuckets([], NOW), { running: 0, needs_you: 0, recent: 0, inactive: 0 });
  });
})();

S.describe('session wait projection', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  // The split moved checkIdleNotify + its four private helpers VERBATIM out of server.js into
  // lib/idle-notify.js, where they read server.js bindings as `_deps.<name>`; append the module
  // with that seam prefix stripped (the same seam-prefix convention the other split sections use) so the source slices below
  // still resolve against the moved body. Every assertion is unchanged.
  const server = require('../../helpers/source-slice').readLogicalSource('packages/ctm/server.js')
    + '\n' + fs.readFileSync(path.join(S.__dirname, '..', 'lib', 'idle-notify.js'), 'utf8')
      .replace(/\b_deps\./g, '')
      .replace(/\nmodule\.exports = [\s\S]*$/, '');
  const FRAME = (over = {}) => ({ seq: 7, state: Object.assign({ kind: 'recovered', state: 'verified', actionSurface: 'recovery', label: 'Recovered approval', requestId: 'shadow:session-waiting:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', actionable: true }, over) });

  S.it('kind table and null when not waiting', () => {
    assert.strictEqual(S.waitProjection({ waitingForInput: false }), null);
    assert.strictEqual(S.waitProjection(null), null);
    const table = {
      input: ['input', '', 'memda:waiting-input', 'Needs your input', 'waiting:input'],
      approval: ['approval', 'permission', 'Waiting for your approval', 'memda:pending-permission'],
      choice: ['choice', 'plan', 'question'],
      interrupted: ['interrupted'],
    };
    for (const [kind, reasons] of Object.entries(table)) for (const r of reasons) assert.strictEqual(S.waitKindFromReason(r), kind, r);
    assert.strictEqual(S.waitKindFromReason('input', { restoreInterrupted: true }), 'interrupted');
  });

  S.it('label priority, title ignored, cap', () => {
    const base = { waitingForInput: true, waitingReason: 'approval', waitingMessage: 'other' };
    const att = { seq: 1, state: { kind: 'hook_park', label: 'npm install' } };
    assert.deepStrictEqual(Object.keys(S.waitProjection(base)), ['kind', 'label', 'at', 'liveConfirmed', 'source', 'actionable', 'approval']);
    let w = S.waitProjection({ ...base, approvalAttention: att });
    assert.strictEqual(w.label, 'npm install'); assert.strictEqual(w.source, 'attention');
    w = S.waitProjection(base);
    assert.strictEqual(w.label, 'other'); assert.strictEqual(w.source, 'message');
    w = S.waitProjection({ waitingForInput: true, waitingReason: 'approval', title: 'T' });
    assert.strictEqual(w.label, ''); assert.strictEqual(w.source, 'reason');
    w = S.waitProjection({ ...base, waitingMessage: 'x'.repeat(400) });
    assert.strictEqual(w.label.length, 160);
    w = S.waitProjection({ ...base, waitingMessage: 'a \n  b' });
    assert.strictEqual(w.label, 'a b');
  });

  S.it('actionable', () => {
    const f = { waitingForInput: true, waitingReason: 'approval' };
    const a = S.waitProjection({ ...f, approvalAttention: FRAME() });
    assert.strictEqual(a.actionable.requestId, 'shadow:session-waiting:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    assert.strictEqual(S.waitProjection({ ...f, approvalAttention: FRAME({ actionable: false }) }).actionable, null);
    assert.strictEqual(S.waitProjection({ waitingForInput: true, waitingReason: 'choice', approvalAttention: FRAME() }).actionable, null);
  });

  S.it('at and liveConfirmed coercion', () => {
    const f = { waitingForInput: true, waitingReason: 'input' };
    assert.strictEqual(S.waitProjection({ ...f, waitingForInputAt: '1234' }).at, 1234);
    assert.strictEqual(S.waitProjection({ ...f, waitingForInputAt: '2026-01-01T00:00:00Z' }).at, Date.parse('2026-01-01T00:00:00Z'));
    assert.strictEqual(S.waitProjection({ ...f, waitingForInputAt: 'nope' }).at, null);
    assert.strictEqual(S.waitProjection(f).at, null);
    assert.strictEqual(S.waitProjection({ ...f, waitingLiveConfirmed: false }).liveConfirmed, false);
    assert.strictEqual(S.waitProjection({ ...f, waitingLiveConfirmed: 1 }).liveConfirmed, null);
  });

  S.it('standupActionForWait', () => {
    assert.deepStrictEqual(S.standupActionForWait(null), { actionKind: 'needs_input', recommendation: 'The session appears to need user input before it can continue.' });
    assert.deepStrictEqual(S.standupActionForWait({ kind: 'approval', label: 'ls' }), { actionKind: 'approval_needed', recommendation: 'Approval needed: ls' });
    assert.strictEqual(S.standupActionForWait({ kind: 'approval', label: '' }).recommendation, 'An approval is waiting in the terminal.');
    assert.deepStrictEqual(S.standupActionForWait({ kind: 'choice', label: 'Pick one' }), { actionKind: 'choice_needed', recommendation: 'Pick one' });
    assert.strictEqual(S.standupActionForWait({ kind: 'choice', label: '' }).recommendation, 'A question is waiting in the terminal.');
    assert.strictEqual(S.standupActionForWait({ kind: 'interrupted', label: '' }).recommendation, 'Interrupted by a CTM restart — send a message to continue.');
    assert.strictEqual(S.standupActionForWait({ kind: 'interrupted', label: 'Cut off' }).recommendation, 'Cut off — send a message to continue.');
    assert.deepStrictEqual(S.standupActionForWait({ kind: 'input', label: 'x' }), { actionKind: 'needs_input', recommendation: 'Ready for your next message.' });
    for (const w of [null, { kind: 'input', label: '' }, { kind: 'interrupted', label: '' }, { kind: 'choice', label: '' }]) {
      assert.strictEqual(/\bapproval\b/i.test(S.standupActionForWait(w).recommendation), false);
    }
  });

  S.it('meta: approval only for approval/permission words', () => {
    let x = 12345; const rnd = () => (x = (x * 1103515245 + 12345) % 2147483648) / 2147483648;
    const corpus = [
      'Would you like to run npm test?', 'Do you want to proceed?', '1. Yes  2. No', '- [ ] approve the PR',
      'Waiting for your approval', 'permission denied', 'Allow this command?', 'Press enter to continue', 'Choose an option',
      'Select a plan', 'approve', 'approved by reviewer', 'Needs your input', 'Esc to cancel', 'Yes, and don\'t ask again',
      'Proceed with edit?', 'Overwrite file?', 'y/n', 'Continue? (y/n)', 'Run this bash command?', 'No permissions needed',
      'Grant permission to read', 'pre-approval step', 'unapproved', 'What should Claude do instead?', 'Enter your message',
      'Plan ready', 'Question: which db?', 'ready', 'idle', 'the approval queue', 'accept edits on',
    ];
    assert.ok(corpus.length >= 30);
    const re = /\bapproval\b|\bpermission\b/i;
    for (let i = 0; i < 2000; i++) {
      const n = 1 + Math.floor(rnd() * 3);
      const line = Array.from({ length: n }, () => corpus[Math.floor(rnd() * corpus.length)]).join(' ');
      const k = S.waitKindFromReason(line);
      if (k === 'approval') assert.ok(re.test(line), line);
      else assert.ok(!re.test(line), line);
    }
    assert.strictEqual(S.waitKindFromReason('- [ ] approve the PR'), 'input');
  });

  function between(startRe, endRe, from = 0) {
    const m = startRe.exec(server.slice(from));
    assert.ok(m, `start ${startRe} not found`);
    const s = from + m.index;
    const rest = server.slice(s + m[0].length);
    const e = endRe.exec(rest);
    assert.ok(e, `end ${endRe} not found`);
    return server.slice(s, s + m[0].length + e.index);
  }

  S.it('reconcile shown branch stores the label before the broadcast', () => {
    const body = between(/async function reconcileSessionWaitState\(/, /return result\('ok', ws\.kind, true\);/);
    // The reconcile branch stores the label through `_setReconciledWaitLabel`
    // (which also captures the inbox menu); the helper itself must still store the label.
    const i = body.indexOf('_setReconciledWaitLabel(session, label, cleanViewport);');
    assert.ok(i > 0);
    const helper = between(/function _setReconciledWaitLabel\(/, /\n}\n/);
    assert.ok(helper.includes("session._waitingForInputMessage = label || '';"));
    assert.ok(i < body.indexOf("type: 'waiting-for-input'"));
    assert.ok(i > body.indexOf('const label = structuralLabel'));
  });

  S.it('hook park raiser stores the label', () => {
    const body = between(/function _raiseHookApprovalCard\(/, /publishApprovalAttention\(/);
    assert.ok(body.includes("session._waitingForInputMessage = label || '';"));
  });

  S.it('idle-notify raiser stores the derived label (never the title fallback) before broadcasting', () => {
    const body = between(/function checkIdleNotify\(/, /label: promptLabel,/);
    const store = "_waitingForInputMessage = derivedPromptLabel;";
    const i = body.indexOf(store);
    assert.ok(i > body.indexOf('const derivedPromptLabel ='));
    assert.ok(body.indexOf('const derivedPromptLabel =') > 0);
    assert.ok(!/_waitingForInputMessage = [^;\n]*session\.title/.test(body));
  });

  S.it('payload and heartbeat projection carry wait', () => {
    const payload = between(/function _sessionPayload\(/, /\n\}\n/);
    assert.ok(payload.includes('wait: waitProjection({'));
    const hb = between(/function _heartbeatProjection\(/, /const signature = JSON\.stringify\(projection\)/);
    assert.ok(hb.includes('wait: waitProjection({'));
    assert.ok(server.indexOf('wait: waitProjection({', server.indexOf('function _heartbeatProjection(')) < server.indexOf('const signature = JSON.stringify(projection)'));
  });

  // The wait record forwards the approval facts for a hook-park banner.
  S.it('forwards the approval facts off a hook_park attention state, keyed last', () => {
    const parkState = {
      seq: 3, state: {
        kind: 'hook_park', actionSurface: 'pending', label: 'node x.js', requestId: 'hook:r1',
        groupKey: 'g1', reasonCode: 'protected_path_write', description: 'Run test suite',
        command: 'cd a; node x.js', reason: 'Writes a protected path', requester: 'general-purpose',
        expiresAt: 1700000000000, actionable: false,
      },
    };
    const w = S.waitProjection({
      waitingForInput: true, waitingReason: 'approval', approvalAttention: parkState,
    });
    assert.deepStrictEqual(Object.keys(w), ['kind', 'label', 'at', 'liveConfirmed', 'source', 'actionable', 'approval']);
    assert.strictEqual(w.actionable, null, 'hook parks are not actionable (record says actionable:false)');
    assert.strictEqual(w.label, 'node x.js');
    assert.strictEqual(w.source, 'attention');
    assert.deepStrictEqual(w.approval, {
      surface: 'pending',
      requestId: 'hook:r1',
      groupKey: 'g1',
      description: 'Run test suite',
      command: 'cd a; node x.js',
      reason: 'Writes a protected path',
      reasonCode: 'protected_path_write',
      requester: 'general-purpose',
      expiresAt: 1700000000000,
      kind: 'hook_park',
      respond: { approve: true, deny: true },
    });

    // Without an attention frame: approval null, other six keys unchanged.
    const noState = S.waitProjection({ waitingForInput: true, waitingReason: 'approval', waitingMessage: 'Waiting' });
    assert.strictEqual(noState.approval, null);
    assert.deepStrictEqual(Object.keys(noState), ['kind', 'label', 'at', 'liveConfirmed', 'source', 'actionable', 'approval']);
    assert.strictEqual(noState.kind, 'approval');
    assert.strictEqual(noState.label, 'Waiting');
    assert.strictEqual(noState.source, 'message');

    // A choice-kind wait never claims approval facts even with a state present.
    const choice = S.waitProjection({ waitingForInput: true, waitingReason: 'choice', approvalAttention: parkState });
    assert.strictEqual(choice.approval, null);
    assert.deepStrictEqual(Object.keys(choice), ['kind', 'label', 'at', 'liveConfirmed', 'source', 'actionable', 'approval']);
  });

  // Phone/desktop parity: for the same hook-park frame, the phone
  // banner lines (public/m/app.js approvalBannerLines) and the desktop chip +
  // Pending card (public/js/app/approvals-ui.js) render the same facts: body =
  // chip shown text, reason = "Why escalated", requester token = "Asked by the
  // … agent", and both minute countdowns agree.
  S.it('parity: the phone banner and the desktop chip/card render the same hook-park facts', async () => {
    const now = Date.now();
    const frame = {
      kind: 'hook_park', state: 'waiting', actionSurface: 'pending', label: 'node x.js',
      requestId: 'hook:r1', groupKey: 'g1', reasonCode: 'protected_path_write',
      description: 'Run the approval test suite', command: 'cd a; node x.js',
      reason: 'Writes a protected path — needs review', requester: 'general-purpose',
      expiresAt: now + 300000, actionable: false,
    };
    const wait = S.waitProjection({
      waitingForInput: true, waitingReason: 'approval',
      approvalAttention: { seq: 1, state: frame },
    });

    // Phone helper: app.js exposes approvalBannerLines only on its browser test
    // hook, so slice the pure function's source and evaluate it standalone.
    const appJs = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'm', 'app.js'), 'utf8');
    const start = appJs.indexOf('function approvalBannerLines(');
    assert.ok(start > 0, 'approvalBannerLines found in public/m/app.js');
    let end = appJs.indexOf('\n  }', start);
    assert.ok(end > start, 'approvalBannerLines body terminated');
    end += '\n  }'.length;
    const approvalBannerLines = new Function(appJs.slice(start, end) + '\n; return approvalBannerLines;')();
    const phone = approvalBannerLines(wait, now);

    // Desktop: chip shown text + card rows out of approvals-ui.js.
    const frontend = require('../../../bin/frontend-source');
    const capture = await frontend.captureFrontendProgram(path.join(S.__dirname, '..', 'public', 'js', 'app', 'approvals-ui.js'));
    const approvalsUi = capture.data.toString('utf8');
    const shownMatch = approvalsUi.match(/const shown = String\(attention\.description \|\| attention\.label \|\| 'Approval'\)\.trim\(\);/);
    assert.ok(shownMatch, 'chip uses the description-first shown text');
    const shown = String(frame.description || frame.label || 'Approval').trim();
    const desktop = { localStorage: { getItem: () => null }, document: { getElementById: () => null } };
    frontend.runFrontendProgram(capture, desktop);
    const desktopExpires = desktop.expiresText(frame.expiresAt, now);

    assert.strictEqual(phone.body, shown, 'phone body === desktop chip shown text');
    assert.strictEqual(phone.reason, 'Writes a protected path — needs review');
    assert.ok(approvalsUi.includes('Why escalated'));
    const requesterRow = approvalsUi.match(/Asked by\\?\(?\`?/);
    assert.ok(approvalsUi.includes('Asked by'), 'desktop card carries the Asked by row');
    assert.strictEqual(phone.requester, 'Asked by the general-purpose agent');
    assert.ok(approvalsUi.includes('the ${liveFrame.state.requester} agent'), 'desktop row text is the same requester token');
    const phoneMinutes = Number(phone.expires.match(/^Expires in (\d+) min/)[1]);
    const desktopMinutes = Number(desktopExpires.match(/^(\d+) min/)[1]);
    assert.strictEqual(phoneMinutes, desktopMinutes, 'phone and desktop agree on the minute count');
    assert.ok(desktopExpires.endsWith('then Claude asks in the terminal'));
  });

});

S.describe('standup card wait truth', () => {
  const base = { id: 'w1', label: 'Wait', lastActivity: S.NOW - 60_000, agentType: 'codex' };

  S.it('a waiting card never says approval unless the wait is an approval', () => {
    const fixtures = [
      { waitingForInput: true, waitingReason: 'input' },
      { waitingForInput: true, waitingReason: 'interrupted', restoreInterrupted: true },
      { waitingForInput: true, waitingReason: 'choice' },
      { waitingForInput: true },
    ];
    for (const f of fixtures) {
      const card = S.classifySessionStandup({ ...base, standupStatus: 'waiting_input', ...f }, {}, S.NOW);
      assert.strictEqual(card.lane, 'needs_user');
      assert.notStrictEqual(card.actionKind, 'approval_needed', JSON.stringify(f));
      assert.strictEqual(/\bapproval\b/i.test(card.recommendation), false, JSON.stringify(f));
    }
  });

  S.it('an interrupted wait reads as interrupted', () => {
    const card = S.classifySessionStandup({
      ...base,
      standupStatus: 'waiting_input',
      waitingForInput: true,
      waitingReason: 'interrupted',
      waitingMessage: 'Interrupted by CTM restart',
      restoreInterrupted: true,
      waitingForInputAt: S.NOW - 60_000,
    }, {}, S.NOW);
    assert.strictEqual(card.actionKind, 'needs_input');
    assert.strictEqual(card.wait.kind, 'interrupted');
    assert.strictEqual(card.recommendation, 'Interrupted by CTM restart \u2014 send a message to continue.');
  });

  S.it('the card forwards the payload wait record as-is', () => {
    const wait = { kind: 'approval', label: 'rm -rf build', at: S.NOW, liveConfirmed: true, source: 'message', actionable: { requestId: 'hook:abc', actions: [] } };
    const card = S.classifySessionStandup({ ...base, standupStatus: 'waiting_input', waitingForInput: true, wait }, {}, S.NOW);
    assert.deepStrictEqual(card.wait, wait);
    assert.strictEqual(card.actionKind, 'approval_needed');
    assert.strictEqual(card.recommendation, 'Approval needed: rm -rf build');
  });

  S.it('the card carries wait.approval.respond/kind for a pending_review with a decision row', () => {
    const approvalAttention = { seq: 5, state: { kind: 'pending_review', state: 'waiting', requestId: 'shadow:1791669946060:358:' + 'a'.repeat(32), decisionRowId: 67161, actionSurface: 'pending', label: 'x' } };
    const card = S.classifySessionStandup({ ...base, standupStatus: 'waiting_input', waitingForInput: true, waitingReason: 'approval', approvalAttention }, {}, S.NOW);
    assert.deepStrictEqual(card.wait.approval.respond, { approve: true, deny: true });
    assert.strictEqual(card.wait.approval.kind, 'pending_review');
  });

  S.it('the card forwards approvalAttention', () => {
    const approvalAttention = { seq: 3, state: { kind: 'hook_park', state: 'waiting', requestId: 'hook:abc', actionable: false, label: 'npm test' } };
    const card = S.classifySessionStandup({ ...base, standupStatus: 'waiting_input', waitingForInput: true, waitingReason: 'approval', approvalAttention }, {}, S.NOW);
    assert.strictEqual(card.approvalAttention.state.requestId, 'hook:abc');
    const none = S.classifySessionStandup({ ...base, standupStatus: 'waiting_input', waitingForInput: true, waitingReason: 'approval' }, {}, S.NOW);
    assert.strictEqual(none.approvalAttention, null);
  });

  S.it('the standup card derives actionKind from the wait record (source-anchored)', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const src = fs.readFileSync(path.join(S.__dirname, '..', 'lib', 'session-standup.js'), 'utf8');
    const server = require('../../helpers/source-slice').readLogicalSource('packages/ctm/server.js');
    assert.ok(src.includes('standupActionForWait(wait)'));
    const card = src.slice(src.indexOf('    evidence,\n'));
    assert.ok(card.includes('wait, approvalAttention:'));
    assert.ok(card.includes('approvalAttention:'));
    assert.ok(server.split('wait: waitProjection({').length - 1 >= 2);
  });
});

S.describe('standup status is the ledger verdict (parity meta-test)', () => {
  const SessionPhase = require('../../../public/js/session-phase.js');
  const wires = ['running', 'waiting_input', 'waiting', 'stalled', 'idle', 'unknown', 'resuming', 'exited'];
  const inputs = [
    {},
    { waitingForInput: true, waitingReason: 'approval', waitingForInputAt: S.NOW - 60e3 },
    { waitingForInput: true, waitingReason: 'input', waitingForInputAt: S.NOW - 60e3 },
    { waitingForInput: true, waitingReason: 'input', waitingForInputAt: S.NOW - 31 * 60e3 },
    { waitingForInput: true, waitingReason: 'choice', waitingForInputAt: S.NOW - 60e3 },
    { waitingForInput: true, waitingReason: '', waitingForInputAt: S.NOW - 60e3 },
    { resume: { schemaVersion: 2, phase: 'awaiting_user', prompt: { kind: 'choice', title: 'Pick' } } },
    { type: 'memda', agentType: 'memda' },
    { type: 'memda', agentType: 'memda', waitingForInput: true, waitingReason: '' },
    { liveStatus: 'running' },
  ];
  for (const wire of wires) {
    S.it(`card.status renders the same phase as the ledger wire ${wire} for every input shape`, () => {
      inputs.forEach((input, index) => {
        // The documented fallback: an `unknown` standupStatus defers to liveStatus (the one input that supplies it).
        if (wire === 'unknown' && input.liveStatus) return;
        const card = S.classifySessionStandup({
          id: 'p', terminalLive: true, lastActivity: new Date(S.NOW - 120e3).toISOString(), standupStatus: wire, ...input,
        }, { summary: {}, status: {} }, S.NOW);
        assert.strictEqual(
          SessionPhase.renderFromRow({ status: card.status }, S.NOW).label,
          SessionPhase.renderFromRow({ status: wire }, S.NOW).label,
          `wire ${wire}, input #${index}`
        );
      });
    });
  }
  S.it('card.verdictAt is the server verdictAt, else liveStatusAt, else 0', () => {
    const base = { id: 'v', standupStatus: 'idle', lastActivity: S.NOW - 1000 };
    assert.strictEqual(S.classifySessionStandup({ ...base, verdictAt: 1234, liveStatusAt: 99 }, {}, S.NOW).verdictAt, 1234);
    assert.strictEqual(S.classifySessionStandup({ ...base, liveStatusAt: 99 }, {}, S.NOW).verdictAt, 99);
    assert.strictEqual(S.classifySessionStandup({ ...base }, {}, S.NOW).verdictAt, 0);
  });
});

// The wait record's `approval` carries the attention kind and the server-computed respond capability.
S.REQ = 'shadow:1791669946060:358:' + 'a'.repeat(32);
S.STATES = {
  hook_park: [{ kind: 'hook_park', state: 'waiting', requestId: 'hook:r1', actionSurface: 'pending', label: 'x', actionable: false }],
  recovered: [
    { kind: 'recovered', state: 'verified', requestId: S.REQ, actionSurface: 'recovery', label: 'x', actionable: true },
    { kind: 'recovered', state: 'verified', requestId: S.REQ, actionSurface: 'recovery', label: 'x', actionable: false },
  ],
  pending_review: [
    { kind: 'pending_review', state: 'waiting', requestId: S.REQ, actionSurface: 'pending', label: 'x', decisionRowId: 67161 },
    { kind: 'pending_review', state: 'waiting', requestId: S.REQ, actionSurface: 'pending', label: 'x' },
  ],
  delivery_blocked: [
    { kind: 'delivery_blocked', state: 'waiting', requestId: S.REQ, actionSurface: 'pending', label: 'x', actionable: true, actions: ['approve_now'] },
    { kind: 'delivery_blocked', state: 'waiting', requestId: '', actionSurface: 'pending', label: 'x', actionable: false },
  ],
};

S.describe('waitProjection approval.respond / approval.kind', () => {
  S.it('respond deep-equals approvalRespondCapabilities(state) and kind matches, for every attention kind', () => {
    for (const kind of S.KINDS) {
      assert.ok(S.STATES[kind] && S.STATES[kind].length, `representative states exist for ${kind}`);
      for (const state of S.STATES[kind]) {
        const w = S.waitProjection({ waitingForInput: true, waitingReason: 'approval', approvalAttention: { seq: 1, state } });
        assert.deepStrictEqual(w.approval.respond, S.approvalRespondCapabilities(state), JSON.stringify(state));
        assert.strictEqual(w.approval.kind, state.kind);
      }
    }
  });

  S.it('pins the concrete capability values', () => {
    const respond = (state) => S.waitProjection({ waitingForInput: true, waitingReason: 'approval', approvalAttention: { seq: 1, state } }).approval.respond;
    assert.deepStrictEqual(respond(S.STATES.hook_park[0]), { approve: true, deny: true });
    assert.deepStrictEqual(respond(S.STATES.pending_review[0]), { approve: true, deny: true });
    assert.deepStrictEqual(respond(S.STATES.pending_review[1]), { approve: false, deny: false });
    assert.deepStrictEqual(respond(S.STATES.delivery_blocked[0]), { approve: true, deny: false });
    assert.deepStrictEqual(respond(S.STATES.recovered[1]), { approve: false, deny: false });
  });

  S.it('non-approval waits and approval waits without a state keep approval: null', () => {
    const st = { seq: 1, state: S.STATES.hook_park[0] };
    for (const reason of ['choice', 'plan', 'question', 'input', 'interrupted']) {
      assert.strictEqual(S.waitProjection({ waitingForInput: true, waitingReason: reason, approvalAttention: st }).approval, null, reason);
    }
    assert.strictEqual(S.waitProjection({ waitingForInput: true, waitingReason: 'approval' }).approval, null);
  });
});

// ---- phone standup model authority -----------------------------
// The phone standup card is the third consumer of the typed authority envelope (after the session
// list and the `created` frame). It must NOT build a second truth tree: the card model text comes
// from the shared `cardModelLabel`/`presentLeadModel` presentation, the card's modelProvider from
// that SAME presentation (null for an unknown/foreign authority), and the phone's provider GROUPING
// from the actual CLI agent identity rather than a model-id guess.
S.presentation = require('../../../public/js/coding-session-model-presentation');
{ const __split_t = require('../../../lib/session-standup'); S.startupTaskPlaceholderSession = __split_t.startupTaskPlaceholderSession; S.selectUnmatchedStartupTaskPlaceholders = __split_t.selectUnmatchedStartupTaskPlaceholders; }

S.OWNER_KEYS = ['ctmSessionId', 'agentType', 'providerSessionId', 'processGeneration'];

S.describe('standup model authority', () => {
  S.it('a known native durable placeholder is an explicit unknown owner, not a missing one', () => {
    const card = S.startupTaskPlaceholderSession({ session_id: 'ctm-ph', label: 'Claude', cmd: 'claude --resume x', type: 'pty' });
    assert.equal(Object.hasOwn(card, 'model_owner'), true, 'the key is PRESENT so no legacy fallback can resurrect a model');
    assert.equal(card.model_owner, null);
    assert.deepStrictEqual(card.model_observation_health,
      { status: 'unavailable', reason: 'owner_unavailable', owner: null, lastSuccessRevision: null });
    assert.equal(card.model_switch_event, null);
  });

  S.it('a non-native placeholder receives no typed authority at all (task.type is not the criterion)', () => {
    for (const task of [
      { session_id: 'ctm-sh', label: 'Shell', cmd: 'bash -l', type: 'shell' },
      { session_id: 'ctm-sh2', label: 'Shell', cmd: 'bash -l', type: 'pty' },
      { session_id: 'ctm-sh3', label: 'Terminal', cmd: '/bin/zsh', type: 'pty' },
    ]) {
      const card = S.startupTaskPlaceholderSession(task);
      assert.equal(Object.hasOwn(card, 'model_owner'), false, `${task.cmd}: no native owner envelope`);
      assert.equal(Object.hasOwn(card, 'model_observation_health'), false);
      assert.equal(Object.hasOwn(card, 'model_switch_event'), false);
    }
  });

  S.it('a memda owned placeholder keeps its own routing and gets no native envelope', () => {
    const card = S.startupTaskPlaceholderSession({ session_id: 'ctm-w', label: 'Memda', cmd: 'memda coding', type: 'memda' });
    assert.equal(Object.hasOwn(card, 'model_owner'), false);
  });

  S.it('matches the shared card presentation for a current owner', () => {
    const session = pauthorityFor.typedSession({ owner: pauthorityFor.authorityFor() });
    // A stale raw id: only the matching owner's own ledger may headline the card.
    session.model_id = 'claude-sonnet-5';
    const card = S.classifySessionStandup(session, {}, S.NOW);
    assert.deepStrictEqual(Object.keys(card.model_owner).sort(), [...S.OWNER_KEYS].sort(), 'only the four core owner fields');
    assert.equal(card.model, 'claude-opus-5');
    assert.equal(card.model, S.presentation.cardModelLabel(card, session.model_state.selection.value, (value) => value),
      'the card text is the SHARED presentation, not a second label rule');
    assert.equal(card.modelProvider, 'anthropic');
    assert.strictEqual(card.provider, 'anthropic');
    assert.deepStrictEqual(Object.keys(card.model_observation_health).sort(),
      ['lastSuccessRevision', 'owner', 'reason', 'status']);
  });

  S.it('a restored / partial owner may only hold a clearly qualified last-observed model', () => {
    for (const [status, reason] of [['restored', 'restored'], ['partial', 'scan_partial'], ['unavailable', 'provider_read_failed']]) {
      const owner = pauthorityFor.authorityFor();
      const session = pauthorityFor.typedSession({ owner, health: { status, reason, owner, lastSuccessRevision: 4 } });
      const card = S.classifySessionStandup(session, {}, S.NOW);
      assert.equal(card.model, 'claude-opus-5 · last observed', `${status} is qualified as last observed`);
      assert.equal(card.model, S.presentation.cardModelLabel(card, session.model_state.selection.value, (value) => value),
        `${status} uses the shared labelled text`);
      assert.equal(card.modelProvider, 'anthropic', `${status} keeps the matching presented provider`);
    }
  });

  S.it('an unknown or foreign owner produces no current model attribution', () => {
    const foreign = pauthorityFor.typedSession({
      owner: pauthorityFor.authorityFor({ id: 'ctm-other', providerSessionId: 'other-thread' }),
      health: { status: 'unavailable', reason: 'owner_unavailable', owner: null, lastSuccessRevision: null },
    });
    foreign.id = 'ctm-1';
    const explicitNull = pauthorityFor.typedSession({
      owner: null,
      health: { status: 'unavailable', reason: 'owner_unavailable', owner: null, lastSuccessRevision: null },
    });
    for (const session of [foreign, explicitNull]) {
      const card = S.classifySessionStandup(session, {}, S.NOW);
      assert.equal(card.model, '', 'no current model attribution');
      assert.equal(card.modelProvider, null, 'a typed unknown/foreign authority clears the presented provider');
      assert.equal(S.presentation.cardModelLabel(card, session.model_id, (value) => value), card.model);
    }
  });

  S.it('groups a typed native session by its CLI agent identity, never by a model-id guess', () => {
    const owner = pauthorityFor.authorityFor({ id: 'ctm-codex', agentType: 'codex', providerSessionId: 'codex-thread' });
    const session = pauthorityFor.typedSession({
      owner, modelId: 'claude-opus-5', providerId: 'anthropic',
      model_state: pauthorityFor.modelLedger(owner, { modelId: 'claude-opus-5', providerId: 'anthropic' }),
    });
    session.agentType = 'codex';
    session.cmd = 'codex';
    session.model_id = 'claude-opus-5';
    delete session.model_provider;
    const card = S.classifySessionStandup(session, {}, S.NOW);
    assert.strictEqual(card.provider, 'openai', 'the actual CLI agent decides the phone grouping');
    assert.equal(card.modelProvider, 'anthropic', 'while the presented model provider still comes from the shared model');

    // A typed foreign authority clears the model attribution but keeps CLI grouping.
    const foreign = { ...session, model_owner: pauthorityFor.authorityFor({ id: 'ctm-elsewhere', agentType: 'codex' }),
      model_observation_health: { status: 'unavailable', reason: 'owner_unavailable', owner: null, lastSuccessRevision: null } };
    const foreignCard = S.classifySessionStandup(foreign, {}, S.NOW);
    assert.strictEqual(foreignCard.provider, 'openai');
    assert.equal(foreignCard.modelProvider, null);
    assert.equal(foreignCard.model, '');
  });

  S.it('a legacy payload with no typed authority keeps the previous label and provider behavior', () => {
    const legacy = { id: 'ctm-legacy', agentType: 'codex', cmd: 'codex', standupStatus: 'idle',
      lastActivity: S.NOW - 1000, model_id: 'gpt-5.5' };
    const card = S.classifySessionStandup(legacy, {}, S.NOW);
    assert.equal(card.model, 'gpt-5.5');
    assert.equal(card.modelProvider, 'openai');
    assert.strictEqual(card.provider, 'openai');
    assert.equal(Object.hasOwn(card, 'model_owner'), false, 'no typed authority is invented for a legacy payload');
  });

  S.it('resolves the card ledger ONCE so a meta-only ledger yields both the label and the provider', () => {
    const owner = pauthorityFor.authorityFor({ id: 'ctm-meta-only' });
    const session = {
      id: 'ctm-meta-only', agentType: 'claude', cmd: 'claude', standupStatus: 'idle', lastActivity: S.NOW - 1000,
      // NO top-level model_state at all: only the metadata representation the classifier already supports.
      meta: { model_state: pauthorityFor.modelLedger(owner, { modelId: 'claude-opus-5', providerId: 'anthropic' }) },
      model_owner: owner,
      model_observation_health: { status: 'current', reason: null, owner, lastSuccessRevision: 4 },
      model_switch_event: null,
    };
    const card = S.classifySessionStandup(session, {}, S.NOW);
    assert.equal(card.model, 'claude-opus-5', 'the meta-shaped ledger still headlines');
    assert.equal(card.modelProvider, 'anthropic', 'and the provider comes from that SAME ledger');
    const wire = JSON.parse(JSON.stringify(card));
    assert.equal(wire.model, 'claude-opus-5');
    assert.equal(wire.modelProvider, 'anthropic');
    assert.deepStrictEqual(wire.model_owner, owner);
  });

  S.it('a conflicting top-level ledger cannot split the label from the provider', () => {
    const owner = pauthorityFor.authorityFor({ id: 'ctm-conflict' });
    const session = {
      id: 'ctm-conflict', agentType: 'claude', cmd: 'claude', standupStatus: 'idle', lastActivity: S.NOW - 1000,
      meta: { model_state: pauthorityFor.modelLedger(owner, { modelId: 'claude-opus-5', providerId: 'anthropic' }) },
      // A DIFFERENT top-level ledger (the shape that used to drive the provider only).
      model_state: pauthorityFor.modelLedger(owner, { modelId: 'gpt-5.5', providerId: 'openai' }),
      model_owner: owner,
      model_observation_health: { status: 'current', reason: null, owner, lastSuccessRevision: 4 },
      model_switch_event: null,
    };
    const card = S.classifySessionStandup(session, {}, S.NOW);
    // meta.model_state wins the established precedence, and BOTH fields come from it.
    assert.equal(card.model, 'claude-opus-5');
    assert.equal(card.modelProvider, 'anthropic');
    assert.equal(card.model, S.presentation.cardModelLabel(card, 'whatever-raw', (value) => value),
      'the label is the shared presentation of the emitted ledger');
  });

  S.it('an explicit null authority survives JSON with no model attribution', () => {
    const session = pauthorityFor.typedSession({
      owner: null,
      health: { status: 'unavailable', reason: 'owner_unavailable', owner: null, lastSuccessRevision: null },
    });
    const card = S.classifySessionStandup(session, {}, S.NOW);
    assert.equal(card.model, '');
    assert.equal(card.modelProvider, null);
    const wire = JSON.parse(JSON.stringify(card));
    assert.equal(Object.hasOwn(wire, 'model_owner'), true, 'the key is present, not dropped');
    assert.equal(wire.model_owner, null);
    assert.equal(wire.model_observation_health.owner, null);
    assert.equal(wire.model_switch_event, null);
    assert.equal(wire.model, '');
    assert.equal(wire.modelProvider, null);
  });

  S.it('a native startup placeholder groups by its ACTUAL CLI, not by the generic pty runtime type', () => {
    for (const [task, expected] of [
      [{ session_id: 'ctm-ph-claude', cmd: 'claude --resume abc', type: 'pty' }, 'anthropic'],
      [{ session_id: 'ctm-ph-claude2', cmd: '/usr/local/bin/claude', type: 'pty' }, 'anthropic'],
      [{ session_id: 'ctm-ph-codex', cmd: 'codex --model gpt-5.5', type: 'pty' }, 'openai'],
      [{ session_id: 'ctm-ph-codex2', cmd: '/opt/homebrew/bin/codex exec', type: 'pty' }, 'openai'],
    ]) {
      const placeholder = S.startupTaskPlaceholderSession(task);
      assert.equal(Object.hasOwn(placeholder, 'model_owner'), true, `${task.cmd}: carries the explicit envelope`);
      assert.equal(placeholder.model_owner, null);
      const card = S.classifySessionStandup(placeholder, {}, S.NOW);
      assert.strictEqual(card.provider, expected, `${task.cmd}: grouped by the real CLI`);
      assert.equal(card.model, '', 'and shows no model for a placeholder with no live owner');
      assert.equal(card.modelProvider, null);
    }
    for (const task of [
      { session_id: 'ctm-ph-shell', cmd: 'bash -l', type: 'pty' },
      { session_id: 'ctm-ph-zsh', cmd: '/bin/zsh', type: 'shell' },
      { session_id: 'ctm-ph-memda', cmd: 'memda coding', type: 'memda' },
    ]) {
      const placeholder = S.startupTaskPlaceholderSession(task);
      assert.equal(Object.hasOwn(placeholder, 'model_owner'), false, `${task.cmd}: no false native envelope`);
      const card = S.classifySessionStandup(placeholder, {}, S.NOW);
      assert.notEqual(card.provider, 'anthropic', `${task.cmd}: never grouped as a native CLI`);
      assert.notEqual(card.provider, 'openai');
    }
  });

  S.it('the snapshot survives a JSON round trip with identical model attribution', () => {
    const session = pauthorityFor.typedSession({ owner: pauthorityFor.authorityFor({ id: 'ctm-rt' }) });
    session.id = 'ctm-rt';
    const snap = S.buildSessionStandupSnapshot({ sessions: [session], now: S.NOW });
    const wire = JSON.parse(JSON.stringify(snap));
    const card = wire.sessions.find((item) => item.id === 'ctm-rt');
    assert.equal(card.model, 'claude-opus-5');
    assert.equal(card.modelProvider, 'anthropic');
    assert.deepStrictEqual(card.model_owner, pauthorityFor.authorityFor({ id: 'ctm-rt' }));
    assert.deepStrictEqual(Object.keys(card.model_observation_health).sort(),
      ['lastSuccessRevision', 'owner', 'reason', 'status']);
    assert.equal(card.model_switch_event, null);
    // No private producer surface may reach the phone card.
    for (const key of ['modelExecutionRecipe', 'executionGrant', '_launchEnvOverrides', 'processedValidCount',
      'modelScanCheckpoint', 'checkpointStored']) {
      assert.equal(Object.hasOwn(card, key), false, `${key} is never on a standup card`);
    }
  });
});

// The standup CARD carries the three machine routing fields by
// copying them off its input session — `_buildStandupSnapshot` stamps local sessions EMPTY and box
// (remote catalog) sessions with the registry values, but ONLY once a machine is registered, so a
// session with no `machine` own-property yields a card with no machine key at all (byte-identity).
S.describe('classifySessionStandup machine routing fields', () => {
  S.it('copies machine/machineName/machineHealth off the input session, trimmed', () => {
    const card = S.classifySessionStandup({
      id: 'box-sess-1', standupStatus: 'running',
      machine: '  box-1  ', machineName: ' Box Alpha ', machineHealth: ' reachable ',
    }, {}, S.NOW);
    assert.equal(card.machine, 'box-1');
    assert.equal(card.machineName, 'Box Alpha');
    assert.equal(card.machineHealth, 'reachable');
  });

  S.it('stamps EMPTY (never undefined) when the session carries the fields blank — a local card', () => {
    const card = S.classifySessionStandup({ id: 'local-1', standupStatus: 'idle', machine: '', machineName: '', machineHealth: '' }, {}, S.NOW);
    assert.equal(card.machine, '');
    assert.equal(card.machineName, '');
    assert.equal(card.machineHealth, '');
    assert.equal(card.machine, '', 'a null/absent value coerces to the empty string, not undefined');
  });

  S.it('adds NO machine key when the input session has no machine own-property (zero-machine byte-identity)', () => {
    const card = S.classifySessionStandup({ id: 'local-2', standupStatus: 'idle' }, {}, S.NOW);
    for (const key of ['machine', 'machineName', 'machineHealth']) {
      assert.equal(Object.hasOwn(card, key), false, `${key} must not be on a zero-machine card`);
    }
  });

  S.it('buildSessionStandupSnapshot keeps the machine fields through the wire shape', () => {
    const snap = S.buildSessionStandupSnapshot({
      sessions: [
        { id: 'local-1', standupStatus: 'idle', machine: '', machineName: '', machineHealth: '' },
        { id: 'box-1', standupStatus: 'running', machine: 'box-1', machineName: 'Box Alpha', machineHealth: 'reachable' },
      ], now: S.NOW,
    });
    const wire = JSON.parse(JSON.stringify(snap));
    const box = wire.sessions.find((card) => card.id === 'box-1');
    assert.equal(box.machine, 'box-1');
    assert.equal(box.machineName, 'Box Alpha');
    assert.equal(box.machineHealth, 'reachable');
    const local = wire.sessions.find((card) => card.id === 'local-1');
    assert.equal(local.machine, '');
    assert.equal(local.machineName, '');
    assert.equal(local.machineHealth, '');
  });
});
