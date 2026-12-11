// @test-inputs: ../../../public/css/app.css
'use strict';
const S = require('../state');
const pmakeElement = require('../parts/01-make-element');
const assert = require('node:assert');



S.describe('stream-view tooltip hover delegation', () => {
  S.beforeEach(() => { pmakeElement.resetState(); });

  S.test('keeps one pending tooltip while the pointer moves across children in the same active row', () => {
    pmakeElement.withFakeTooltipTimers(({ scheduled, cleared }) => {
      const list = pmakeElement.makeElement('div');
      const { row, dot, label, status } = pmakeElement.mkSessionRow('sess-hover');
      list.appendChild(row);
      S.SV._streamState.tooltipEl = pmakeElement.makeElement('div');

      S.SV._handleStreamTooltipMouseOver({ target: dot, relatedTarget: null }, list);
      const firstTimer = S.SV._streamState.tooltipTimer;
      const firstReqId = S.SV._streamState._tooltipReqId;

      S.SV._handleStreamTooltipMouseOut({ target: dot, relatedTarget: label }, list);
      S.SV._handleStreamTooltipMouseOver({ target: label, relatedTarget: dot }, list);
      S.SV._handleStreamTooltipMouseOut({ target: label, relatedTarget: status }, list);
      S.SV._handleStreamTooltipMouseOver({ target: status, relatedTarget: label }, list);

      assert.strictEqual(scheduled.length, 1, 'child-to-child movement should not reschedule the hover timer');
      assert.strictEqual(cleared.length, 0, 'child-to-child movement should not clear the hover timer');
      assert.strictEqual(S.SV._streamState.tooltipTimer, firstTimer);
      assert.strictEqual(S.SV._streamState._tooltipReqId, firstReqId);
    });
  });

  S.test('cancels a pending tooltip when the pointer leaves before activation', () => {
    pmakeElement.withFakeTooltipTimers(({ scheduled, cleared }) => {
      const list = pmakeElement.makeElement('div');
      const outside = pmakeElement.makeElement('div');
      const { row, label } = pmakeElement.mkSessionRow('sess-leave');
      list.appendChild(row);
      S.SV._streamState.tooltipEl = pmakeElement.makeElement('div');
      S.SV._streamState.tooltipEl.style.display = 'none';

      S.SV._handleStreamTooltipMouseOver({ target: label, relatedTarget: null }, list);
      const firstReqId = S.SV._streamState._tooltipReqId;
      S.SV._handleStreamTooltipMouseOut({ target: label, relatedTarget: outside }, list);

      assert.strictEqual(scheduled.length, 1, 'initial row enter should schedule one timer');
      assert.strictEqual(cleared.length, 1, 'leaving before activation should clear the pending timer');
      assert.ok(S.SV._streamState._tooltipReqId > firstReqId, 'leaving the row should invalidate pending fetches');
      assert.strictEqual(S.SV._streamState.tooltipEl.style.display, 'none');
    });
  });

  S.test('keeps a visible tooltip open after the pointer leaves the row', () => {
    pmakeElement.withFakeTooltipTimers(({ scheduled, cleared }) => {
      const list = pmakeElement.makeElement('div');
      const outside = pmakeElement.makeElement('div');
      const { row, label } = pmakeElement.mkSessionRow('sess-visible');
      list.appendChild(row);
      S.SV._streamState.tooltipEl = pmakeElement.makeElement('div');
      S.SV._streamState.tooltipEl.style.display = 'block';
      S.SV._streamState._tooltipActiveSessionId = 'sess-visible';
      const firstReqId = S.SV._streamState._tooltipReqId;

      S.SV._handleStreamTooltipMouseOut({ target: label, relatedTarget: outside }, list);

      assert.strictEqual(scheduled.length, 0, 'leaving an already-open row should not schedule work');
      assert.strictEqual(cleared.length, 0, 'leaving an already-open row should not clear the visible tooltip');
      assert.strictEqual(S.SV._streamState._tooltipReqId, firstReqId);
      assert.strictEqual(S.SV._streamState.tooltipEl.style.display, 'block');
    });
  });

  S.test('clicking inside the tooltip preserves it, clicking outside dismisses it', () => {
    const tooltip = pmakeElement.makeElement('div');
    const text = pmakeElement.makeElement('span');
    const outside = pmakeElement.makeElement('button');
    tooltip.appendChild(text);
    S.SV._streamState.tooltipEl = tooltip;
    S.SV._streamState.tooltipEl.style.display = 'block';
    S.SV._streamState.tooltipEl.dataset.sessionId = 'sess-copyable';
    S.SV._streamState._tooltipActiveSessionId = 'sess-copyable';
    const firstReqId = S.SV._streamState._tooltipReqId;

    S.SV._handleStreamTooltipDocumentPointerDown({ target: text });
    assert.strictEqual(S.SV._streamState.tooltipEl.style.display, 'block');
    assert.strictEqual(S.SV._streamState._tooltipActiveSessionId, 'sess-copyable');
    assert.strictEqual(S.SV._streamState._tooltipReqId, firstReqId);

    S.SV._handleStreamTooltipDocumentPointerDown({ target: outside });
    assert.strictEqual(S.SV._streamState.tooltipEl.style.display, 'none');
    assert.strictEqual(S.SV._streamState._tooltipActiveSessionId, null);
    assert.ok(S.SV._streamState._tooltipReqId > firstReqId);
  });

  S.test('hovering another session schedules replacement without hiding the current tooltip', () => {
    pmakeElement.withFakeTooltipTimers(({ scheduled, cleared }) => {
      const list = pmakeElement.makeElement('div');
      const first = pmakeElement.mkSessionRow('sess-first');
      const second = pmakeElement.mkSessionRow('sess-second');
      list.appendChild(first.row);
      list.appendChild(second.row);
      S.SV._streamState.tooltipEl = pmakeElement.makeElement('div');
      S.SV._streamState.tooltipEl.style.display = 'block';
      S.SV._streamState._tooltipActiveSessionId = 'sess-first';
      const firstReqId = S.SV._streamState._tooltipReqId;

      S.SV._handleStreamTooltipMouseOver({ target: second.label, relatedTarget: first.label }, list);

      assert.strictEqual(scheduled.length, 1);
      assert.strictEqual(cleared.length, 0);
      assert.strictEqual(S.SV._streamState._tooltipPendingSessionId, 'sess-second');
      assert.strictEqual(S.SV._streamState._tooltipActiveSessionId, 'sess-first');
      assert.strictEqual(S.SV._streamState.tooltipEl.style.display, 'block');
      assert.ok(S.SV._streamState._tooltipReqId > firstReqId, 'replacement should invalidate older tooltip fetches');
    });
  });

  S.test('project tooltip metadata names CTM worktrees by repo and worktree', () => {
    const info = S.SV._tooltipProjectInfo({
      meta: {
        cwd: '/Users/example/ws/project/.claude/worktrees/perf',
        cmd: 'claude',
      },
    });

    assert.deepStrictEqual(info, {
      name: 'tools / perf',
      path: '/Users/example/ws/project/.claude/worktrees/perf',
      shortPath: '~/ws/project/.claude/worktrees/perf',
      kind: 'worktree',
    });
  });

  S.test('project tooltip metadata falls back to regular folder name and shortened path', () => {
    const info = S.SV._tooltipProjectInfo({
      meta: {
        cwd: '/Users/example/ws/example-projects/example-cloud',
      },
    });

    assert.strictEqual(info.name, 'example-cloud');
    assert.strictEqual(info.path, '/Users/example/ws/example-projects/example-cloud');
    assert.strictEqual(info.shortPath, '~/ws/example-projects/example-cloud');
    assert.strictEqual(info.kind, 'project');
  });

  S.test('renders freshness-aware current task and refreshes while tooltip stays open', async () => {
    const tooltip = pmakeElement.makeElement('div');
    const { row } = pmakeElement.mkSessionRow('sess-freshness');
    S.fakeDocument.body.appendChild(row);
    S.SV._streamState.tooltipEl = tooltip;
    globalThis.state = {
      sessions: new Map([
        ['sess-freshness', {
          meta: {
            id: 'sess-freshness',
            label: 'Tooltip freshness',
            agentSessionId: 'agent-freshness',
            cmd: 'codex exec',
            lastActivity: Date.now(),
          },
          _streamStatus: 'running',
        }],
      ]),
    };

    const responses = [
      {
        status: 'running',
        currentTask: {
          text: 'Fix stale session tooltip summaries',
          source: 'latest-prompt',
          freshness: 'updating',
          confidence: 'medium',
          updatedAt: Date.now(),
        },
        aiSummary: {
          text: 'Reviewing the email template handling',
          status: 'stale',
          model: 'mock:old',
          updatedAt: Date.now() - 60000,
        },
        progress: { bullets: [], phase: 'running' },
        turnCount: 2,
        lastActivity: Date.now(),
      },
      {
        status: 'running',
        currentTask: {
          text: 'Fix tooltip to prioritize the newest user prompt',
          source: 'latest-prompt',
          freshness: 'updating',
          confidence: 'medium',
          updatedAt: Date.now(),
        },
        aiSummary: {
          text: 'Still catching up from the previous summary',
          status: 'updating',
          model: 'mock:old',
          updatedAt: Date.now() - 30000,
        },
        progress: { bullets: [], phase: 'running' },
        turnCount: 3,
        lastActivity: Date.now(),
      },
    ];
    let fetchCalls = 0;
    S._fetchImpl = async () => ({
      ok: true,
      json: async () => responses[Math.min(fetchCalls++, responses.length - 1)],
    });

    await S.SV.showStreamTooltip('sess-freshness', row);
    assert.match(tooltip.textContent, /Current Task/);
    assert.match(tooltip.textContent, /Latest prompt/);
    assert.match(tooltip.textContent, /Updating/);
    assert.match(tooltip.textContent, /Fix stale session tooltip summaries/);
    assert.match(tooltip.textContent, /AI Summary/);
    assert.match(tooltip.textContent, /Reviewing the email template handling/);

    S.SV.handleStreamMessage({
      type: 'stream-event',
      ctmSessionId: 'sess-freshness',
      sessionId: 'agent-freshness',
      data: { type: 'user', text: 'Fix tooltip to prioritize the newest user prompt' },
    });
    // The refetch is scheduled on a real debounce timer, so poll on a real interval
    // (tools/wait-for.js) -- the local setImmediate-based waitFor above spins its whole
    // budget in a few ms and returned before the timer could fire (flaked 1/2 at
    // concurrency 14). The wait carries no deadline of its own: it
    // ends on the assertion's condition or on this file's hang guard.
    await S.sharedWaitFor(() => fetchCalls >= 2, { intervalMs: 20, label: 'tooltip refetch after live user event' });

    assert.ok(fetchCalls >= 2, 'visible tooltip should refetch after live user events');
    assert.match(tooltip.textContent, /Fix tooltip to prioritize the newest user prompt/);
    assert.doesNotMatch(tooltip.textContent, /Fix stale session tooltip summaries/);
    S.SV.hideStreamTooltip();
  });

  S.test('renders a Background work section from the declared background set', async () => {
    const tooltip = pmakeElement.makeElement('div');
    const { row } = pmakeElement.mkSessionRow('sess-bgwork');
    S.fakeDocument.body.appendChild(row);
    S.SV._streamState.tooltipEl = tooltip;
    globalThis.state = {
      sessions: new Map([
        ['sess-bgwork', {
          meta: { id: 'sess-bgwork', label: 'Bg work', agentSessionId: 'agent-bgwork', cmd: 'claude', lastActivity: Date.now() },
          _streamStatus: 'running',
          _statusRow: {
            backgroundWork: { count: 1, types: { shell: 1 }, tasks: [{ id: 'b1', type: 'shell', label: 'sleep 90', since: Date.now() - 5000 }] },
          },
        }],
      ]),
    };
    S._fetchImpl = async () => ({
      ok: true,
      json: async () => ({
        status: 'running',
        currentTask: { text: 'Wait on shell', source: 'latest-prompt', freshness: 'fresh', confidence: 'medium', updatedAt: Date.now() },
        progress: { bullets: [], phase: 'running' },
        turnCount: 1,
        lastActivity: Date.now(),
      }),
    });
    await S.SV.showStreamTooltip('sess-bgwork', row);
    assert.match(tooltip.textContent, /Background work/);
    assert.match(tooltip.textContent, /sleep 90/);
    S.SV.hideStreamTooltip();
  });
});

S.describe('stream-view status application', () => {
  S.beforeEach(() => { pmakeElement.resetState(); });

  // The effective badge is the server verdict ROW; a stream status can no longer flip it,
  // and applyStreamStatus no longer overwrites meta.lastActivity (the badge clock is lastAgentOutputAt).
  S.test('an unchanged stream status reports unchanged and never overwrites meta.lastActivity', () => {
    const now = 100000;
    const sid = 'sess-effective-status';
    const session = {
      _streamStatus: 'running',
      _streamStatusAt: now - 120000,
      meta: { cmd: 'codex', lastActivity: 5 },
    };
    globalThis.state = { sessions: new Map([[sid, session]]) };
    globalThis.getSessionStatus = () => ({ cls: 'idle' });
    let standupRefreshes = 0;
    globalThis.scheduleStandupRefresh = () => { standupRefreshes += 1; };

    const changed = S.SV.applyStreamStatus({
      ctmSessionId: sid,
      status: 'running',
      timestamp: now,
      lastActivity: now,
    });

    assert.strictEqual(changed, false);
    assert.strictEqual(session._streamStatus, 'running');
    assert.strictEqual(session._streamStatusAt, now);
    assert.strictEqual(session.meta.lastActivity, 5, 'stream events no longer overwrite meta.lastActivity');
    assert.strictEqual(standupRefreshes, 0);
  });

  S.test('a changed stream status reports changed and schedules one standup refresh', () => {
    const sid = 'sess-changed-status';
    const session = { _streamStatus: 'running', meta: { cmd: 'codex' } };
    globalThis.state = { sessions: new Map([[sid, session]]) };
    globalThis.getSessionStatus = () => ({ cls: 'idle' });
    let standupRefreshes = 0;
    globalThis.scheduleStandupRefresh = () => { standupRefreshes += 1; };
    assert.strictEqual(S.SV.applyStreamStatus({ ctmSessionId: sid, status: 'idle', timestamp: 1 }), true);
    assert.strictEqual(session._streamStatus, 'idle');
    assert.strictEqual(standupRefreshes, 1);
  });

  S.test('keeps restore narration flags through a running stream status while terminal bootstrap is pending', () => {
    const sid = 'sess-bootstrap-pending';
    const session = { _terminalBootstrapPending: true, _restoreStarting: true, _restoreResuming: true, meta: { restoreStarting: true, restoreResuming: true } };
    globalThis.state = { sessions: new Map([[sid, session]]) }; globalThis.getSessionStatus = () => ({ cls: 'resuming' });
    globalThis.window._ctmState = { _serverReady: true };
    S.SV.applyStreamStatus({ ctmSessionId: sid, status: 'running', timestamp: 1 });
    assert.strictEqual(session._restoreStarting, true); assert.strictEqual(session._restoreResuming, true);
    S.SV.applyStreamStatus({ ctmSessionId: sid, status: 'idle', timestamp: 1.5 });
    assert.strictEqual(session._restoreStarting, true); assert.strictEqual(session._restoreResuming, true);
    session._terminalBootstrapPending = false;
    session._terminalBootstrapAwaitingLive = { since: 1, socketGeneration: 7 };
    S.SV.applyStreamStatus({ ctmSessionId: sid, status: 'running', timestamp: 2 });
    assert.strictEqual(session._restoreStarting, true); assert.strictEqual(session._restoreResuming, true);
    session._terminalBootstrapAwaitingLive = null;
    S.SV.applyStreamStatus({ ctmSessionId: sid, status: 'running', timestamp: 3 });
    assert.strictEqual(session._restoreStarting, false); assert.strictEqual(session._restoreResuming, false);
  });

  // The Codex pending-demotion hold is deleted. A stream idle is just a stream status: it
  // never zeroes or defers a client hold (there is none) and never touches the verdict row.
  S.test('a stream idle status does not touch the client verdict row or any hold field', () => {
    const now = 100000;
    const sid = 'sess-codex-no-hold';
    const row = { status: 'running', verdictAt: now };
    const session = { _streamStatus: 'running', _statusRow: row, meta: { cmd: 'codex' } };
    globalThis.state = { sessions: new Map([[sid, session]]) };
    globalThis.getSessionStatus = () => ({ cls: 'running' });
    const changed = S.SV.applyStreamStatus({ ctmSessionId: sid, status: 'idle', timestamp: now });
    assert.strictEqual(changed, true);
    assert.strictEqual(session._streamStatus, 'idle');
    assert.strictEqual(session._statusRow, row);
    assert.strictEqual(session._codexRunningHoldUntil, undefined);
    assert.strictEqual(session._codexPendingNonRunningStatus, undefined);
  });
});

// ── Carries: continued turns and overflow hydration ────────────────────────────────
S.describe('Carries: continued turns and overflow hydration', () => {
  S.beforeEach(() => { pmakeElement.resetState(); });

  const MR = require('../../../public/js/message-renderer');

  // Carry: an older page cut mid-turn renders a promptless "Prompt unavailable"
  // header keyed `turn:<turnId>`. When the older-history lane later delivers
  // that turn's prompt, the KEYED reconcile must replace the placeholder
  // header in place — not leave a second, headerless twin behind.
  S.test('a promptless "Prompt unavailable" header is replaced in place once the older lane delivers its prompt', () => {
    const ctx = { runtimeLive: false, latestTurnId: 't9', importState: 'in_sync', sessionId: 'sess-cont' };
    const continuationTurns = MR.buildTurns([
      { kind: 'assistant_final', provenance: 'agent', turnId: 't9', role: 'assistant',
        text: 'Tail of an older turn', historyIndex: 41 },
    ], ctx);
    const container = pmakeElement.makeElement('div');
    container.dataset.turnMode = 'conversation';
    const continuation = MR.createConversationTurn(continuationTurns[0], { expanded: false, ctx });
    container.appendChild(continuation);
    assert.equal(continuation.dataset.turnKey, 'turn:t9');
    assert.match(continuation.textContent, /Prompt unavailable/);

    const completeTurns = MR.buildTurns([
      { kind: 'user_prompt', provenance: 'human', turnId: 't9', role: 'user',
        text: 'The prompt the older page was cut before', historyIndex: 40 },
      { kind: 'assistant_final', provenance: 'agent', turnId: 't9', role: 'assistant',
        text: 'Tail of an older turn', historyIndex: 41 },
    ], ctx);
    const staged = pmakeElement.makeElement('div');
    staged.dataset.turnMode = 'conversation';
    staged.appendChild(MR.createConversationTurn(completeTurns[0], { expanded: false, ctx }));

    S.SV._reconcileConversationPageDomLegacy(container, staged);

    const turns = pmakeElement.findAllByClass(container, 'prompt-turn');
    assert.equal(turns.length, 1, 'the keyed reconcile replaces, it never twins');
    assert.equal(turns[0].dataset.turnKey, 'turn:t9');
    assert.doesNotMatch(turns[0].textContent, /Prompt unavailable/);
    assert.match(turns[0].textContent, /The prompt the older page was cut before/);
  });

  // Parity, extended to the PROJECTION path. The same durable
  // records rendered through (a) MR.buildTurns + MR.createConversationTurn and
  // (b) stream-view's window projection must produce identical turn keys, badge
  // text and body child counts. Expectations are LITERAL.
  const parityRecords = [
    { id: 'r0', kind: 'context_note', provenance: 'harness_context', turnId: 'setup',
      role: 'user', text: 'Session setup note', historyIndex: 0 },
    { id: 'r1', kind: 'user_prompt', provenance: 'human', turnId: 't1',
      role: 'user', text: 'First prompt', historyIndex: 1 },
    { id: 'r2', kind: 'assistant_reasoning', provenance: '', turnId: 't1',
      role: 'assistant', text: 'Thinking about it', historyIndex: 2 },
    { id: 'r3', kind: 'assistant_progress', provenance: '', turnId: 't1',
      role: 'assistant', text: 'Still working', historyIndex: 3 },
    { id: 'r4', kind: 'assistant_final', provenance: '', turnId: 't1',
      role: 'assistant', text: 'First answer', historyIndex: 4 },
    { id: 'r5', kind: 'user_prompt', provenance: 'human', turnId: 't2',
      role: 'user', text: 'Second prompt', historyIndex: 5 },
    { id: 'r6', kind: 'assistant_final', provenance: '', turnId: 't2',
      role: 'assistant', text: 'Second answer', historyIndex: 6 },
  ];

  const turnShape = container => pmakeElement.findAllByClass(container, 'prompt-turn').map(turn => ({
    key: turn.dataset.turnKey,
    badge: pmakeElement.findByClass(turn, 'prompt-turn-meta')?.textContent || '',
    bodyChildren: (pmakeElement.findByClass(turn, 'prompt-turn-response')?.children || []).length,
  }));

  // The Conversation tab has ONE turn-building path: store TurnRecords -> MR.buildTurns -> the
  // single mint (_mintConversationTurnNode). The v4 form of parityRecords:
  const parityTurnRecords = [
    { turnId: 'setup', ordinal: 0, kind: 'setup', startedAtMs: 1000, endedAtMs: 1000, rowCount: 1, byteCount: 10,
      entries: [{ kind: 'context_note', stableKey: 'r0', provenance: 'harness_context', text: 'Session setup note', createdAtMs: 1000 }] },
    { turnId: 't1', ordinal: 1, kind: 'human', startedAtMs: 2000, endedAtMs: 2000, rowCount: 4, byteCount: 60,
      prompt: { stableKey: 'r1', text: 'First prompt', createdAtMs: 2000, provenance: 'human' },
      entries: [
        { kind: 'assistant_reasoning', stableKey: 'r2', text: 'Thinking about it', createdAtMs: 2000 },
        // Two chunks of ONE answer (the server chunks a long run): one continuous card.
        { kind: 'answer', stableKeys: ['r3'], text: 'Still working', createdAtMs: 2000, final: false, hiddenReasoningCount: 0 },
        { kind: 'answer', stableKeys: ['r4'], text: 'First answer', createdAtMs: 2000, final: true, hiddenReasoningCount: 0 },
      ] },
    { turnId: 't2', ordinal: 2, kind: 'human', startedAtMs: 3000, endedAtMs: 3000, rowCount: 2, byteCount: 30,
      prompt: { stableKey: 'r5', text: 'Second prompt', createdAtMs: 3000, provenance: 'human' },
      entries: [{ kind: 'answer', stableKeys: ['r6'], text: 'Second answer', createdAtMs: 3000, final: true, hiddenReasoningCount: 0 }] },
  ];

  S.test('the window projection renders each TurnRecord as one card with LITERAL keys, badges and bodies', async () => {
    const sid = 'sess-t4-projection';
    const container = pmakeElement.makeElement('div');
    container.dataset.turnMode = 'conversation';
    container.dataset.sessionId = sid;
    assert.equal(await S.SV._populateConversationTurnsFromRecords(container, sid, parityTurnRecords), true);
    assert.deepEqual(turnShape(container), [
      { key: 'turn:setup', badge: '1 detail', bodyChildren: 1 },
      { key: 'turn:t1', badge: 'Thinking 1', bodyChildren: 2 },
      { key: 'turn:t2', badge: 'Latest', bodyChildren: 1 },
    ]);
    const answer = pmakeElement.findAllByClass(pmakeElement.findAllByClass(container, 'prompt-turn')[1], 'review-msg')
      .find(node => node.dataset.kind === 'assistant_final');
    assert.ok(answer, 'the merged answer card carries data-kind="assistant_final"');
    assert.equal(answer.dataset.messageId, 'r3', 'identified by the FIRST row of the answer run');
    assert.match(answer.textContent, /Still working[\s\S]*First answer/, 'both chunks are one body');
    for (const id of ['r1', 'r3', 'r4', 'r6']) {
      assert.equal(S.SV._conversationEventAlreadySeen(sid, { id }), true, `${id} is marked seen`);
    }
  });

  // `_stampConversationTurnNode` keys on `data-turn-entry`, not on the node's position: an entry
  // whose renderer returns null leaves no node, and no later node may take its identity.
  S.test('a turn entry that renders nothing does not shift the later rows\' identities', async () => {
    const sid = 'sess-entry-skip';
    const records = [{
      turnId: 't1', ordinal: 0, kind: 'human', startedAtMs: 1, endedAtMs: 1, rowCount: 6, byteCount: 60,
      prompt: { stableKey: 'p1', text: 'Prompt', createdAtMs: 1, provenance: 'human' },
      entries: [
        { kind: 'answer', stableKeys: ['a1'], text: 'First answer', createdAtMs: 1, final: false, hiddenReasoningCount: 0 },
        { kind: 'context_note', stableKey: 'n1', provenance: 'harness_context', text: 'note one', createdAtMs: 1 },
        // An assistant answer with no text renders NOTHING (message-renderer.js).
        { kind: 'answer', stableKeys: ['a2'], text: '', createdAtMs: 1, final: false, hiddenReasoningCount: 0 },
        { kind: 'context_note', stableKey: 'n2', provenance: 'harness_context', text: 'note two', createdAtMs: 1 },
        { kind: 'answer', stableKeys: ['a3'], text: 'Third answer', createdAtMs: 1, final: true, hiddenReasoningCount: 0 },
      ],
    }];
    const container = pmakeElement.makeElement('div');
    container.dataset.turnMode = 'conversation';
    container.dataset.sessionId = sid;
    assert.equal(await S.SV._populateConversationTurnsFromRecords(container, sid, records), true);

    const body = pmakeElement.findByClass(pmakeElement.findAllByClass(container, 'prompt-turn')[0], 'prompt-turn-response');
    const nodes = Array.from(body.children);
    assert.deepEqual(nodes.map(node => node.dataset.turnEntry), ['0', '1', '3', '4'],
      'the blank entry (index 2) left no node, and every later node still names ITSELF');
    assert.equal(nodes[2].dataset.messageId, 'n2');
    assert.equal(nodes[3].dataset.messageId, 'a3');
    assert.equal(pmakeElement.findAllByClass(body, 'review-msg').filter(node => node.dataset.messageId === 'a2').length, 0,
      'a skipped entry leaves no node and no stamp anywhere in the body');
  });

  // Dropping live tool rows must still mark them seen.
  S.test('live tool rows are dropped, and marked seen so a re-delivery cannot render a twin', async () => {
    const sid = 'sess-fold-keeps-rows';
    const overflowEvent = {
      type: 'user', id: 'tool-2', messageId: 'tool-2', timestamp: 'T2',
      data: {
        text: '[Tool result: Read]',
        contentOverflow: { sessionId: sid, messageIndex: 2, originalBytes: 99_000 },
      },
    };
    const events = [
      { type: 'user', data: { text: 'Do it', role: 'user' }, timestamp: 'T0',
        id: 'p1', kind: 'user_prompt', provenance: 'human', turnId: 't1', historyIndex: 0 },
      { type: 'assistant', id: 'tool-1', messageId: 'tool-1', timestamp: 'T1',
        data: { text: '[Tool: Bash]' } },
      overflowEvent,
      { type: 'assistant', id: 'tool-3', messageId: 'tool-3', timestamp: 'T3',
        data: { text: '[Tool: Read]' } },
    ];
    const container = pmakeElement.makeElement('div');
    container.dataset.turnMode = 'conversation';
    container.dataset.sessionId = sid;
    S.SV.populateConversationView(container, events);

    // Tool calls are not conversation rows (user ruling): dropped, not folded.
    const body = pmakeElement.findByClass(pmakeElement.findAllByClass(container, 'prompt-turn')[0], 'prompt-turn-response');
    assert.equal(Array.from(body.children).filter(el => !el.classList.contains('prompt-turn-empty')).length, 0,
      'no activity node, no tool cards');
    assert.equal(pmakeElement.findAllByClass(container, 'conversation-overflow-load').length, 0, 'no loader for a dropped row');
    for (const id of ['tool-1', 'tool-2', 'tool-3']) {
      const original = events.find(evt => evt.id === id);
      assert.equal(S.SV._conversationEventAlreadySeen(sid, original), true,
        `${id} must be marked seen or a live re-delivery renders a twin`);
    }
  });

  // Review's live tail (the only remaining "append one card" path) and the row-event populate
  // agree on the same records: same keys, same body child counts, same badges, same fingerprint.
  S.test('Review live append and the row-event populate agree on the same durable records', () => {
    const sid = 'sess-append-vs-populate';
    const events = S.SV._messagesToEvents(parityRecords, sid);

    const appendContainer = pmakeElement.makeElement('div');
    appendContainer.dataset.turnMode = 'conversation';
    appendContainer.dataset.sessionId = sid;
    for (const evt of events) {
      S.SV._appendReviewLiveEvent(appendContainer, evt, S.SV._defaultTurnCtx(appendContainer, sid));
    }
    S.SV._refreshLatestPromptTurnStatus(sid, appendContainer);

    const populateContainer = pmakeElement.makeElement('div');
    populateContainer.dataset.turnMode = 'conversation';
    populateContainer.dataset.sessionId = sid;
    S.SV.populateConversationView(populateContainer, events);

    const appendShape = turnShape(appendContainer);
    assert.deepEqual(appendShape.map(turn => turn.key), turnShape(populateContainer).map(turn => turn.key));
    assert.deepEqual(appendShape.map(turn => turn.bodyChildren), turnShape(populateContainer).map(turn => turn.bodyChildren));
    assert.deepEqual(appendShape.map(turn => turn.badge), turnShape(populateContainer).map(turn => turn.badge));
    assert.deepEqual(appendShape, [
      { key: 'setup:sess-append-vs-populate', badge: '1 detail', bodyChildren: 1 },
      { key: 'turn:t1', badge: 'Thinking 1', bodyChildren: 3 },
      { key: 'turn:t2', badge: 'Latest', bodyChildren: 1 },
    ]);
  });

  // The projection DROPS live (not-yet-durable) tool rows: tool activity is not
  // a conversation row (user ruling), and once ingest catches up the
  // durable page has no row for them either.
  S.test('the row-event populate drops live tool rows instead of folding them into an activity entry', () => {
    const sid = 'sess-live-tool-fold';
    const events = [
      { type: 'user', data: { text: 'Do the thing', role: 'user' }, timestamp: 'T0',
        id: 'p1', kind: 'user_prompt', provenance: 'human', turnId: 't1', historyIndex: 0 },
      { type: 'stream-event', data: { type: 'assistant', text: '[Tool: Bash]' }, timestamp: 'T1', id: 'l1' },
      { type: 'stream-event', data: { type: 'assistant', text: '[Tool: Read]' }, timestamp: 'T2', id: 'l2' },
      { type: 'stream-event', data: { type: 'assistant', text: 'Done.' }, timestamp: 'T3', id: 'l3' },
    ];
    const container = pmakeElement.makeElement('div');
    container.dataset.turnMode = 'conversation';
    container.dataset.sessionId = sid;
    S.SV.populateConversationView(container, events);

    const turns = pmakeElement.findAllByClass(container, 'prompt-turn');
    assert.equal(turns.length, 1);
    assert.equal(turns[0].dataset.turnKey, 'turn:t1');
    const body = pmakeElement.findByClass(turns[0], 'prompt-turn-response');
    assert.equal(body.children.length, 1, 'the answer only; the two tool rows are gone');
    assert.doesNotMatch(container.textContent, /2 tools|\[Tool:/);
    for (const id of ['l1', 'l2']) {
      assert.equal(S.SV._conversationEventAlreadySeen(sid, events.find(evt => evt.id === id)), true, `${id} marked seen`);
    }
  });

  // Carry: "Load full content" patched the DOM but left the RESIDENT record
  // truncated, so the next window projection re-materialized the pre-hydration
  // text as a second copy. Hydration now replaces the store record in place.
  S.test('overflow hydration replaces the resident entry so a re-projection cannot re-truncate it', () => {
    const sid = 'sess-overflow-store';
    const container = pmakeElement.mkContainer(sid);
    container.dataset.turnMode = 'conversation';
    const controller = S.SV._conversationController(sid, container);
    controller.activate(S.SV._ensureConversationWindowStructure(container));
    controller.deliverPage({
      contractVersion: 4, status: 'ready', generation: '2', hasOlder: false, hasNewer: false, turnCount: 1,
      turns: [{
        turnId: 't7', ordinal: 7, kind: 'human', firstPositionKey: '00007|a', cursor: '00007|a|t7|2', startedAtMs: 1, endedAtMs: 2,
        rowCount: 2, byteCount: 10,
        prompt: { stableKey: 'p7', text: 'ask', createdAtMs: 1, provenance: 'human' },
        entries: [{ kind: 'answer', stableKeys: ['overflow-row'], text: 'truncated…', createdAtMs: 2, final: true, hiddenReasoningCount: 0 }],
      }],
    });
    assert.match(controller.store.turnById('t7').entries[0].text, /truncated/);

    const hydrated = S.SV._hydrateConversationStoreRecord(sid, container, {
      id: 'overflow-row',
      type: 'assistant',
      data: { text: 'the complete, hydrated body' },
    });

    assert.equal(hydrated, true);
    const turn = controller.store.turnById('t7');
    assert.equal(turn.entries[0].text, 'the complete, hydrated body');
    assert.deepEqual(turn.entries[0].stableKeys, ['overflow-row'], 'replaced in place — no second copy under a new id');
    assert.equal(turn.entries.length, 1);
    assert.equal(controller.store.turnWindow().length, 1);
  });
});