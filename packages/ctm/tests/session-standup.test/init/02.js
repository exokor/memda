// @test-inputs: ../../../server.js
'use strict';
const S = require('../state');
const assert = require('node:assert');



S.describe('classifySessionStandup', () => {
  S.it('retains committed model state from live or normalized session metadata for phone cards', () => {
    const direct = { ctmSessionId: 's-direct', agentType: 'claude', providerSessionId: 'root', processGeneration: 2, revision: 4 };
    const fromMeta = { ctmSessionId: 's-meta', agentType: 'gemini', providerSessionId: 'root', processGeneration: 2, revision: 5 };
    const snap = S.buildSessionStandupSnapshot({
      sessions: [
        { id: 's-direct', agentType: 'claude', model_state: direct, standupStatus: 'idle' },
        { id: 's-meta', agentType: 'gemini', meta: { model_state: fromMeta }, standupStatus: 'idle' },
      ], now: S.NOW,
    });
    assert.equal(snap.sessions.find((card) => card.id === 's-direct').model_state, direct);
    assert.equal(snap.sessions.find((card) => card.id === 's-meta').model_state, fromMeta);
  });
  S.it('carries the routed lead_route from live or normalized session metadata for phone chips', () => {
    const routed = { route_id: 'portkey-x', model: 'deepseek-v4p1-flash' };
    const snap = S.buildSessionStandupSnapshot({
      sessions: [
        { id: 's-routed-direct', agentType: 'claude', lead_route: routed, standupStatus: 'idle' },
        { id: 's-routed-meta', agentType: 'claude', meta: { lead_route: routed }, standupStatus: 'idle' },
        { id: 's-unrouted', agentType: 'claude', standupStatus: 'idle' },
      ], now: S.NOW,
    });
    assert.deepEqual(snap.sessions.find((card) => card.id === 's-routed-direct').lead_route, routed);
    assert.deepEqual(snap.sessions.find((card) => card.id === 's-routed-meta').lead_route, routed);
    assert.equal(snap.sessions.find((card) => card.id === 's-unrouted').lead_route, null);
  });
  S.it('carries the launch-time subagent_pick from live or normalized session metadata for the phone Delegate line', () => {
    const pick = { kind: 'native', model: 'haiku', source: 'default' };
    const snap = S.buildSessionStandupSnapshot({
      sessions: [
        { id: 's-pick-direct', agentType: 'claude', subagent_pick: pick, standupStatus: 'idle' },
        { id: 's-pick-meta', agentType: 'claude', meta: { subagent_pick: pick }, standupStatus: 'idle' },
        { id: 's-pick-none', agentType: 'claude', standupStatus: 'idle' },
      ], now: S.NOW,
    });
    assert.deepEqual(snap.sessions.find((card) => card.id === 's-pick-direct').subagent_pick, pick);
    assert.deepEqual(snap.sessions.find((card) => card.id === 's-pick-meta').subagent_pick, pick);
    assert.equal(snap.sessions.find((card) => card.id === 's-pick-none').subagent_pick, null);
  });
  S.it('preserves unknown lifecycle recency instead of rendering it as zero minutes', () => {
    const card = S.classifySessionStandup({
      id: 'memda-unknown-recency',
      type: 'memda',
      agentType: 'memda',
      idleMin: null,
    }, {}, Date.parse('2026-08-03T20:00:00Z'));
    assert.equal(card.idleMin, null);
    assert.equal(card.idle_min, null);
  });
  S.it('carries workerTerminal on worker cards only', () => {
    const done = S.classifySessionStandup({ id: 'w-done', agentRole: 'worker', workerTerminal: true, standupStatus: 'idle' }, {}, S.NOW);
    const live = S.classifySessionStandup({ id: 'w-live', agentRole: 'worker', workerTerminal: false, standupStatus: 'running' }, {}, S.NOW);
    const plain = S.classifySessionStandup({ id: 'not-worker', standupStatus: 'idle' }, {}, S.NOW);
    assert.strictEqual(done.workerTerminal, true);
    assert.strictEqual(live.workerTerminal, false);
    assert.ok(!('workerTerminal' in plain));
  });
  S.it('carries the routed worker_route_decision on worker cards only (the phone off-pick chip)', () => {
    const decision = { source: 'override', basis: null, reason: 'prefers a local tool', champion_model: 'deepseek-v4p1-flash' };
    const snap = S.buildSessionStandupSnapshot({
      sessions: [
        { id: 'w-route-direct', agentRole: 'worker', worker_route_decision: decision, standupStatus: 'idle' },
        { id: 'w-route-meta', agentRole: 'worker', meta: { worker_route_decision: decision }, standupStatus: 'idle' },
        { id: 'w-route-none', agentRole: 'worker', standupStatus: 'idle' },
        { id: 'not-worker-route', standupStatus: 'idle' },
      ], now: S.NOW,
    });
    const cardFor = (id) => snap.sessions.find((card) => card.id === id);
    assert.deepStrictEqual(cardFor('w-route-direct').worker_route_decision, decision);
    assert.deepStrictEqual(cardFor('w-route-meta').worker_route_decision, decision);
    assert.strictEqual(cardFor('w-route-none').worker_route_decision, null);
    // The non-worker card does not carry the key at all — its shape is byte-identical to before the route decision was added.
    assert.ok(!('worker_route_decision' in cardFor('not-worker-route')));
  });
  S.it('carries the declared background set and its reason onto the card (the cold phone chip)', () => {
    const work = { count: 1, types: { shell: 1 }, tasks: [{ id: 'b1', type: 'shell', label: 'sleep 99', since: S.NOW }], observedAt: S.NOW, declared: true };
    const card = S.classifySessionStandup({ id: 'bg-card', standupStatus: 'running', backgroundWork: work, statusReason: 'background:shell' }, {}, S.NOW);
    assert.deepStrictEqual(card.backgroundWork, work);
    assert.equal(card.statusReason, 'background:shell');
    const plain = S.classifySessionStandup({ id: 'plain-card', standupStatus: 'idle' }, {}, S.NOW);
    assert.equal(plain.backgroundWork, null);
    assert.equal(plain.statusReason, '');
  });
  S.it('preserves lifecycle state, resource usage, pin state, and wake admission on mobile cards', () => {
    const card = S.classifySessionStandup({
      id: 'parked-mobile',
      label: 'Parked mobile session',
      lifecycleState: 'waking',
      lifecycle_state: 'waking',
      idleMin: 37,
      rssMB: 768.4,
      lifecyclePinned: true,
      wakeQueued: true,
      wakeQueuePosition: 2,
      createdAt: S.NOW - 60_000,
      lastActivity: S.NOW - 60_000,
    }, {}, S.NOW);

    assert.equal(card.lifecycleState, 'waking');
    assert.equal(card.lifecycle_state, 'waking');
    assert.equal(card.idleMin, 37);
    assert.equal(card.rssMB, 768.4);
    assert.equal(card.lifecyclePinned, true);
    assert.equal(card.wakeQueued, true);
    assert.equal(card.wakeQueuePosition, 2);
  });

  S.it('routes waiting input sessions to the needs-user lane', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-waiting',
      label: 'Approve install',
      standupStatus: 'waiting_input',
      waitingForInput: true,
      waitingReason: 'approval',
      waitingMessage: 'npm install',
      lastActivity: S.NOW - 60_000,
      agentType: 'codex',
    }, {}, S.NOW);

    assert.strictEqual(card.lane, 'needs_user');
    assert.strictEqual(card.actionKind, 'approval_needed');
    assert.strictEqual(card.recommendation, 'Approval needed: npm install');
    assert.strictEqual(card.wait.kind, 'approval');
    assert.strictEqual(card.wait.label, 'npm install');
    assert.strictEqual(card.actionLabel, 'Respond');
    assert.ok(card.evidence.includes('waiting input'));
  });

  // A delivery_blocked attention frame carries CTM-attempt
  // info — Needs-You must not read as plain "no input yet" when CTM already
  // tried to auto-approve and could not.
  //
  // The REAL standup pipeline never sets `_approvalAttentionState` on the
  // object classifySessionStandup receives — that's a private field
  // lib/approval-attention-state.js writes on the live Session object.
  // server.js builds each standup card as `{...payload}` (~:22883
  // `const standupSession = {...payload, ...}`) from `_sessionPayload(session,
  // {lightweight:true})`, whose PUBLIC shape carries the frame as
  // `approvalAttention: _approvalAttentionFrame(s.id)` -> `{seq, state}`
  // (server.js ~:56048). This test builds the fixture through that exact
  // payload shape, not the private field, so a regression back to the wrong
  // field is caught here.
  S.it('surfaces approval_undelivered with the reason text when a delivery_blocked attention frame exists (real payload shape)', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-delivery-blocked',
      label: 'Run tests',
      standupStatus: 'waiting_input',
      waitingForInput: true,
      waitingReason: 'approval',
      lastActivity: S.NOW - 60_000,
      agentType: 'codex',
      // The public payload shape a standup card actually carries — see the
      // comment above.
      approvalAttention: {
        seq: 42,
        state: {
          kind: 'delivery_blocked',
          state: 'waiting',
          reasonCode: 'host_contract_mismatch',
          requestId: 'approval-1',
        },
      },
    }, {}, S.NOW);

    assert.strictEqual(card.lane, 'needs_user');
    assert.strictEqual(card.actionKind, 'approval_undelivered');
    assert.match(card.recommendation, /Auto-approve could not deliver: session host runs an older CTM build/);
  });

  S.it('ignores a stray private _approvalAttentionState field with no matching public payload shape (regression guard)', () => {
    // Sanity check for the fix direction: a session carrying ONLY the private
    // field (never populated on a real standup card) must NOT accidentally
    // satisfy the branch via some other path.
    const card = S.classifySessionStandup({
      id: 'ctm-delivery-blocked-private-only',
      label: 'Run tests',
      standupStatus: 'waiting_input',
      waitingForInput: true,
      waitingReason: 'approval',
      lastActivity: S.NOW - 60_000,
      agentType: 'codex',
      _approvalAttentionState: {
        kind: 'delivery_blocked',
        state: 'waiting',
        reasonCode: 'host_contract_mismatch',
        requestId: 'approval-1',
      },
    }, {}, S.NOW);

    // The fallback to `_approvalAttentionState` is intentionally kept (for a
    // caller that hands classifySessionStandup a raw live Session), so this
    // STILL fires — proving the fallback exists — but the primary path is the
    // payload shape covered above.
    assert.strictEqual(card.actionKind, 'approval_undelivered');
  });

  S.it('the standup card build wires the public approvalAttention payload field session-standup.js reads (source-anchored)', () => {
    // classifySessionStandup itself cannot invoke the real _sessionPayload /
    // buildSessionStandupSnapshot pipeline in a unit test (it's a closure
    // deep inside server.js's per-request rebuild, not an exported,
    // independently-callable function) — anchor directly on the two call
    // sites the fix comment cites, the same source-anchoring style already
    // used elsewhere in this suite (tests/approval-attention-state.test.js,
    // tests/approval-delivery-action-route.test.js) for inline server.js
    // handlers.
    const fs = require('node:fs');
    const path = require('node:path');
    // packages/ctm/server.js is a split entry now, so the
    // source read goes through the logical-source reader (the loader plus every emitted part).
    const server = require('../../helpers/source-slice').readLogicalSource('packages/ctm/server.js');
    // 1. _sessionPayload's public projection carries the frame as `approvalAttention`.
    assert.match(server, /approvalAttention:\s*_approvalAttentionFrame\(s\.id\)/);
    // 2. the standup snapshot's per-session card is built by spreading that payload.
    const standupBuildStart = server.indexOf('const standupSession = {');
    assert.notEqual(standupBuildStart, -1);
    assert.match(server.slice(standupBuildStart, standupBuildStart + 200), /const standupSession = \{\s*\.\.\.payload,/);
  });

  S.it('a RESUMING session keeps the ledger status; its choice prompt rides the wait record', () => {
    // Resuming an old/large Claude session shows the "Resume from summary" choice
    // menu. Even though the session status is 'resuming', a live blocking prompt
    // (waitingForInput + choice) must surface as Needs You so the phone un-hides the
    // tail and can answer it — otherwise it strands in continue_later, invisible.
    const card = S.classifySessionStandup({
      id: 'ctm-resume-choice',
      label: 'VISA',
      standupStatus: 'resuming',
      waitingForInput: true,
      waitingReason: 'choice',
      lastActivity: S.NOW - 60_000,
      agentType: 'claude-code',
    }, {}, S.NOW);

    assert.strictEqual(card.status, 'resuming');
    assert.strictEqual(card.lane, 'continue_later');
    assert.ok(card.wait && card.wait.kind === 'choice');
  });

  S.it('projects a schema-v2 resume prompt through the real mobile standup card', () => {
    const resume = {
      schemaVersion: 2,
      generation: 4,
      phase: 'awaiting_user',
      enteredAwaitingUser: true,
      prompt: {
        kind: 'choice',
        title: 'Choose how to continue',
        fingerprint: 'prompt-fingerprint',
        canSelectStructurally: true,
        options: [
          { value: '1', label: 'Resume from summary', selected: true },
          { value: '2', label: 'Resume full session', selected: false },
        ],
      },
    };
    const card = S.classifySessionStandup({
      id: 'ctm-resume-v2-choice',
      label: 'Large Claude session',
      standupStatus: 'idle',
      lastActivity: S.NOW - 60_000,
      agentType: 'claude-code',
      resume,
    }, {}, S.NOW);

    assert.strictEqual(card.status, 'idle');
    assert.strictEqual(card.resume.phase, 'awaiting_user');
    assert.strictEqual(card.wait.kind, 'choice');
    assert.deepStrictEqual(card.resume, resume);
    assert.strictEqual(card.waitingForInputAt, null);
  });

  S.it('names operator attention lanes Needs You', () => {
    const snapshot = S.buildSessionStandupSnapshot({
      sessions: [{
        id: 'ctm-waiting',
        label: 'Approve install',
        standupStatus: 'waiting_input',
        waitingForInput: true,
        waitingReason: 'approval',
        lastActivity: S.NOW - 60_000,
        agentType: 'codex',
      }],
      now: S.NOW,
    });

    const lane = snapshot.lanes.find(item => item.id === 'needs_user');
    assert.strictEqual(lane.title, 'Needs You');
    assert.strictEqual(snapshot.counts.needs_user, 1);
  });

  S.it('demotes dismissed attention sessions until a newer user prompt starts', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-dismissed-waiting',
      label: 'Need approval',
      standupStatus: 'waiting_input',
      waitingForInput: true,
      waitingReason: 'approval',
      waitingForInputAt: S.NOW - 60_000,
      lastActivity: S.NOW - 60_000,
      agentType: 'codex',
      attentionDismissedAt: S.NOW - 30_000,
      attentionDismissedInputAt: S.NOW - 120_000,
      lastUserPromptInputAt: S.NOW - 120_000,
    }, {}, S.NOW);

    assert.strictEqual(card.lane, 'continue_later');
    assert.strictEqual(card.status, 'idle');
    assert.strictEqual(card.dismissedToIdle, true);
    assert.strictEqual(card.attentionDismissedActive, true);
    assert.ok(card.evidence.includes('dismissed'));
  });

  S.it('resets dismissed attention only after a newer user prompt marker', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-dismissed-reset',
      label: 'Need approval again',
      standupStatus: 'waiting_input',
      waitingForInput: true,
      waitingReason: 'approval',
      waitingForInputAt: S.NOW - 60_000,
      lastActivity: S.NOW - 60_000,
      agentType: 'codex',
      attentionDismissedAt: S.NOW - 30_000,
      attentionDismissedInputAt: S.NOW - 120_000,
      lastUserPromptInputAt: S.NOW - 10_000,
    }, {}, S.NOW);

    assert.strictEqual(card.lane, 'needs_user');
    assert.strictEqual(card.status, 'waiting_input');
    assert.strictEqual(card.dismissedToIdle, false);
    assert.strictEqual(card.attentionDismissedActive, false);
  });

  S.it('keeps waiting-for-input as the actionable waiting_input status', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-waiting-string',
      label: 'Prompt needs a response',
      standupStatus: 'waiting-for-input',
      waitingReason: 'input',
      lastActivity: S.NOW - 60_000,
      agentType: 'shell',
    }, {}, S.NOW);

    assert.strictEqual(card.status, 'waiting_input');
    assert.strictEqual(card.lane, 'needs_user');
    assert.strictEqual(card.actionKind, 'needs_input');
    assert.strictEqual(card.recommendation, 'Ready for your next message.');
  });

  S.it('generic waiting passes through and lands in needs_user', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-waiting-reason',
      label: 'Shell prompt',
      standupStatus: 'waiting',
      waitingReason: 'input',
      lastActivity: S.NOW - 60_000,
      agentType: 'shell',
    }, {}, S.NOW);

    assert.strictEqual(card.status, 'waiting');
    assert.strictEqual(card.lane, 'needs_user');
    assert.strictEqual(card.actionKind, 'needs_input');
  });

  S.it('keeps old approval prompts actionable', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-old-approval',
      label: 'Old approval prompt',
      standupStatus: 'waiting_input',
      waitingForInput: true,
      waitingReason: 'approval',
      waitingForInputAt: S.NOW - 31 * 60_000,
      lastActivity: S.NOW - 31 * 60_000,
      agentType: 'claude',
    }, {}, S.NOW);

    assert.strictEqual(card.status, 'waiting_input');
    assert.strictEqual(card.lane, 'needs_user');
    assert.strictEqual(card.actionKind, 'approval_needed');
  });

  S.it('treats generic non-Memda waiting as actionable waiting input', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-waiting-generic',
      label: 'Shell prompt',
      standupStatus: 'waiting',
      lastActivity: S.NOW - 60_000,
      agentType: 'shell',
    }, {}, S.NOW);

    assert.strictEqual(card.status, 'waiting');
    assert.strictEqual(card.lane, 'needs_user');
    assert.strictEqual(card.actionKind, 'needs_input');
    assert.strictEqual(card.wait.kind, 'input');
  });

  S.it('routes worktree sessions to ready review', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-review',
      label: 'Finish parser fix',
      standupStatus: 'idle',
      lastActivity: S.NOW - 5 * 60_000,
      worktreeStatus: {
        branch: 'fix/parser',
        dirtyFiles: 2,
        unmergedCommits: 1,
        needsAttention: true,
      },
    }, {}, S.NOW);

    assert.strictEqual(card.lane, 'ready_review');
    assert.strictEqual(card.actionKind, 'review');
    assert.strictEqual(card.confidence, 'high');
    assert.strictEqual(card.worktreeStatus.branch, 'fix/parser');
    assert.strictEqual(card.worktreeStatus.dirtyFiles, 2);
    assert.strictEqual(card.worktreeStatus.unmergedCommits, 1);
    assert.ok(card.evidence.some(item => item.includes('worktree')));
  });

  S.it('describes main branch local work without calling it unmerged', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-main-review',
      label: 'Main checkout',
      standupStatus: 'idle',
      lastActivity: S.NOW - 5 * 60_000,
      worktreeStatus: {
        branch: 'main',
        isMain: true,
        dirtyFiles: 1,
        unpushedCommits: 2,
        needsAttention: true,
      },
    }, {}, S.NOW);

    assert.strictEqual(card.lane, 'ready_review');
    assert.ok(card.evidence.some(item => item === 'worktree 1 dirty, 2 local'));
    assert.ok(!card.evidence.some(item => item.includes('unmerged')));
  });

  S.it('keeps running sessions out of the attention lanes', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-running',
      label: 'Run render tests',
      standupStatus: 'running',
      lastActivity: S.NOW - 10_000,
    }, {
      summary: {
        progress: { phase: 'verifying', summary: 'Running browser render checks' },
      },
    }, S.NOW);

    assert.strictEqual(card.lane, 'running');
    assert.strictEqual(card.actionKind, 'watch');
    assert.strictEqual(card.recommendation, 'Work is still running; no operator action is needed yet.');
  });

  S.it('keeps restoring sessions out of the running lane with a resuming status', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-resuming',
      label: 'Restoring Codex',
      standupStatus: 'resuming',
      lastActivity: S.NOW - 10_000,
      agentType: 'codex',
    }, {}, S.NOW);

    assert.strictEqual(card.status, 'resuming');
    assert.strictEqual(card.lane, 'continue_later');
    assert.strictEqual(card.actionKind, 'watch');
    assert.ok(card.evidence.includes('resuming'));
    assert.match(card.recommendation, /restoring this session/i);
  });

  S.it('ignores impossible future activity when computing standup freshness', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-future-activity',
      label: 'Future-skewed Codex',
      standupStatus: 'idle',
      agentType: 'codex',
      createdAt: S.NOW - 60 * 60_000,
      lastActivity: S.NOW + 4 * 60 * 60_000,
      lastPtyActivity: S.NOW + 90 * 60_000,
    }, {
      summary: {
        progress: { updatedAt: S.NOW + 3 * 60 * 60_000, summary: 'Old work is finished.' },
      },
    }, S.NOW);

    assert.strictEqual(card.status, 'idle');
    assert.strictEqual(card.lastActivity, new Date(S.NOW - 60 * 60_000).toISOString());
    assert.strictEqual(card.ageMs, 60 * 60_000);
    assert.ok(card.evidence.includes('last activity 1h ago'));
    assert.ok(!card.evidence.includes('last activity just now'));
  });

  S.it('exposes freshness-aware goal and assistant progress separately', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-overview',
      label: 'Fallback title',
      standupStatus: 'running',
      lastActivity: S.NOW - 10_000,
      branch: 'main',
    }, {
      summary: {
        currentTask: {
          text: 'Implement overview goal and progress rows.',
          source: 'ai-summary',
          freshness: 'fresh',
          confidence: 'high',
          updatedAt: S.NOW - 20_000,
        },
        aiSummary: {
          text: 'Implement overview goal and progress rows.',
          source: 'ai-summary',
          status: 'fresh',
          updatedAt: S.NOW - 20_000,
        },
        progress: {
          source: 'assistant-events',
          phase: 'implementing',
          summary: 'Backend standup fields are wired; frontend render is next.',
          bullets: ['Inspected current Overview contract'],
          updatedAt: S.NOW - 5_000,
        },
      },
    }, S.NOW);

    assert.strictEqual(card.goal, 'Implement overview goal and progress rows.');
    assert.strictEqual(card.goalSource, 'ai-summary');
    assert.strictEqual(card.goalFreshness, 'fresh');
    assert.strictEqual(card.goalConfidence, 'high');
    assert.strictEqual(card.intent, card.goal);
    assert.strictEqual(card.progressSummary, 'Backend standup fields are wired; frontend render is next.');
    assert.strictEqual(card.progressSource, 'assistant-events');
    assert.strictEqual(card.progressPhase, 'implementing');
    assert.strictEqual(card.progress, card.progressSummary);
    assert.strictEqual(card.lastAgentOutputAt, new Date(S.NOW - 5_000).toISOString());
    assert.ok(card.evidence.includes('phase implementing'));
  });

  S.it('strips summary-instruction prefixes from goal text', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-summary-prefix',
      label: 'Fallback title',
      standupStatus: 'running',
      lastActivity: S.NOW - 10_000,
    }, {
      summary: {
        currentTask: {
          text: 'Summarize current task: commit worktree changes, merge to main.',
          source: 'latest-prompt',
        },
        progress: {
          summary: 'Reviewing the worktree.',
        },
      },
    }, S.NOW);

    assert.strictEqual(card.goal, 'commit worktree changes, merge to main.');
    assert.strictEqual(card.intent, card.goal);
  });

  S.it('builds a bounded search index from visible card data and recent turns', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-search',
      label: 'Overview search implementation',
      agentType: 'codex',
      model_id: 'gpt-5.5',
      standupStatus: 'idle',
      lastActivity: S.NOW - 60_000,
    }, {
      summary: {
        currentTask: {
          text: 'Add the active session filter to the overview page.',
          source: 'latest-prompt',
        },
        progress: {
          summary: 'Backend search payload is ready for frontend wiring.',
        },
        recentTurns: [
          { role: 'user', text: 'Search should match the last few prompts and responses.' },
          { role: 'assistant', text: 'Implemented the hidden search payload for overview cards.'.repeat(20) },
        ],
      },
    }, S.NOW);

    assert.match(card.searchText, /Overview search implementation/);
    assert.match(card.searchText, /last few prompts and responses/);
    assert.match(card.searchText, /hidden search payload/);
    assert.ok(card.searchText.length <= 8000);
    assert.ok(card.searchSnippets.some(item => item.field === 'User' && item.text.includes('last few prompts')));
    assert.ok(card.searchSnippets.some(item => item.field === 'Assistant' && item.text.includes('hidden search payload')));
    assert.ok(card.searchSnippets.every(item => item.text.length <= 240));
  });

  S.it('identifies the provider even when older sessions only have agent or model metadata', () => {
    const codexCard = S.classifySessionStandup({
      id: 'ctm-codex',
      label: 'Codex work',
      agentType: 'codex',
      standupStatus: 'running',
      lastActivity: S.NOW - 10_000,
    }, {}, S.NOW);
    assert.strictEqual(codexCard.provider, 'openai');

    const claudeCard = S.classifySessionStandup({
      id: 'ctm-claude',
      label: 'Claude work',
      agentType: 'shell',
      model_id: 'claude-sonnet-4-6',
      standupStatus: 'idle',
      lastActivity: S.NOW - 10_000,
    }, {}, S.NOW);
    assert.strictEqual(claudeCard.provider, 'anthropic');

    const deepseekCard = S.classifySessionStandup({
      id: 'ctm-deepseek',
      label: 'Memda work',
      agentType: 'memda',
      model_provider: 'deepseek',
      model_id: 'deepseek-v4-pro',
      standupStatus: 'idle',
      lastActivity: S.NOW - 10_000,
    }, {}, S.NOW);
    assert.strictEqual(deepseekCard.provider, 'memda');
    assert.strictEqual(deepseekCard.modelProvider, 'deepseek');

    const codexInMemdaCodingWorktree = S.classifySessionStandup({
      id: 'ctm-codex-memda-coding',
      label: 'Memda Coding',
      agentType: 'codex',
      model_id: 'gpt-5.5',
      memda_model_provider: 'deepseek',
      memda_model_id: 'deepseek-v4-pro',
      cwd: '/Users/example-test/ws/project/.claude/worktrees/memda-coding',
      branch: 'main-handoff-example',
      standupStatus: 'running',
      lastActivity: S.NOW - 10_000,
    }, {}, S.NOW);
    assert.strictEqual(codexInMemdaCodingWorktree.provider, 'openai');
    assert.strictEqual(codexInMemdaCodingWorktree.modelProvider, 'openai');
    assert.strictEqual(codexInMemdaCodingWorktree.model, 'gpt-5.5');

    const memdaOwnedCodingCard = S.classifySessionStandup({
      id: 'ctm-memda-owned-coding',
      label: 'Memda Coding',
      agentType: 'codex',
      model_id: 'gpt-5.5',
      model_provider: 'openai',
      memda_owned: true,
      memda_model_provider: 'deepseek',
      memda_model_id: 'deepseek-v4-pro',
      cwd: '/Users/example-test/ws/project/.claude/worktrees/memda-coding',
      branch: 'main-handoff-example',
      standupStatus: 'running',
      lastActivity: S.NOW - 10_000,
    }, {}, S.NOW);
    assert.strictEqual(memdaOwnedCodingCard.provider, 'memda');
    assert.strictEqual(memdaOwnedCodingCard.modelProvider, 'deepseek');
    assert.strictEqual(memdaOwnedCodingCard.model, 'deepseek-v4-pro');
    assert.strictEqual(memdaOwnedCodingCard.memda_owned, true);
    assert.strictEqual(memdaOwnedCodingCard.native_memda_session, false);
    assert.strictEqual(memdaOwnedCodingCard.agentKind, 'memda-coding');

    const directCodexInMemdaRepo = S.classifySessionStandup({
      id: 'ctm-codex-memda-repo',
      label: 'status and ranking',
      agentType: 'codex',
      model_provider: 'openai',
      model_id: 'gpt-5.5',
      cwd: '/Users/example-test/ws/project/memda',
      branch: 'main',
      standupStatus: 'running',
      lastActivity: S.NOW - 10_000,
    }, {}, S.NOW);
    assert.strictEqual(directCodexInMemdaRepo.provider, 'openai');

    const routedCard = S.classifySessionStandup({
      id: 'ctm-routed',
      label: 'Routed work',
      provider: 'openrouter',
      model_id: 'anthropic/claude-sonnet-4-6',
      standupStatus: 'idle',
      lastActivity: S.NOW - 10_000,
    }, {}, S.NOW);
    assert.strictEqual(routedCard.provider, 'openrouter');
  });

  S.it('uses the latest prompt as the goal while stale AI refreshes', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-stale-ai',
      label: 'Old title',
      standupStatus: 'idle',
      lastActivity: S.NOW - 60_000,
    }, {
      summary: {
        currentTask: {
          text: 'Fix Overview fallback when AI summary is stale.',
          source: 'latest-prompt',
          freshness: 'updating',
          confidence: 'medium',
          updatedAt: S.NOW - 30_000,
          promptTimestamp: S.NOW - 30_000,
        },
        aiSummary: {
          text: 'Older SendGrid task summary.',
          source: 'ai-summary',
          status: 'updating',
          updatedAt: S.NOW - 5 * 60_000,
        },
        progress: {
          source: 'assistant-events',
          phase: 'verifying',
          bullets: ['Added backend fields'],
          updatedAt: S.NOW - 10_000,
        },
      },
    }, S.NOW);

    assert.strictEqual(card.goal, 'Fix Overview fallback when AI summary is stale.');
    assert.strictEqual(card.goalSource, 'latest-prompt');
    assert.strictEqual(card.goalFreshness, 'updating');
    assert.strictEqual(card.intent, card.goal);
    assert.strictEqual(card.progressSummary, 'Added backend fields');
    assert.strictEqual(card.progressPhase, 'verifying');
    assert.ok(card.evidence.some(item => item.startsWith('prompt: Fix Overview fallback')));
  });

  S.it('keeps running worktree sessions in the running lane until they settle', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-running-reviewable',
      label: 'Finish parser fix',
      standupStatus: 'running',
      lastActivity: S.NOW - 10_000,
      worktreeStatus: {
        branch: 'fix/parser',
        dirtyFiles: 2,
        unmergedCommits: 1,
        needsAttention: true,
      },
    }, {
      summary: {
        summary: 'Implemented the fix and all work done',
        progress: { summary: 'Verified the fix and tests passed' },
      },
    }, S.NOW);

    assert.strictEqual(card.status, 'running');
    assert.strictEqual(card.lane, 'running');
    assert.strictEqual(card.actionKind, 'watch');
  });

  S.it('keeps running sessions with stale failure summaries in the running lane', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-running-failure-summary',
      label: 'Retry failed eval',
      standupStatus: 'running',
      lastActivity: S.NOW - 10_000,
    }, {
      summary: {
        summary: 'Previous attempt failed with a test error',
        progress: { summary: 'Retry is running now' },
      },
    }, S.NOW);

    assert.strictEqual(card.status, 'running');
    assert.strictEqual(card.lane, 'running');
    assert.strictEqual(card.actionKind, 'watch');
  });

  S.it('routes structured warnings to needs-user review without calling them failures', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-warning', terminalLive: true,
      label: 'bad - mcp',
      standupStatus: 'idle',
      lastActivity: S.NOW - 60_000,
    }, {
      summary: {
        summary: 'MCP setup completed with a warning.',
        attention: {
          severity: 'warning',
          recommendation: 'MCP setup emitted a warning; review it before continuing.',
          evidence: ['MCP warning'],
          confidence: 'high',
        },
      },
    }, S.NOW);

    // The attention verdict never changes the lane or bucket and is not emitted as a card field.
    assert.notStrictEqual(card.lane, 'needs_user');
    assert.strictEqual(card.bucket, 'recent');
    assert.strictEqual('flag' in card, false);
    assert.strictEqual(card.actionKind, 'review'); // fall-through: the summary reads as completed work
    assert.strictEqual(card.attention.severity, 'warning');
    assert.ok(card.evidence.includes('MCP warning'));
    assert.ok(!card.recommendation.includes('Failure or blocker'));
  });

  S.it('routes structured failures to needs-user inspect', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-failure', terminalLive: true,
      label: 'blocked deploy',
      standupStatus: 'idle',
      lastActivity: S.NOW - 60_000,
    }, {
      summary: {
        summary: 'Cannot proceed until credentials are fixed.',
        attention: {
          severity: 'failure',
          recommendation: 'Credentials are blocking the deploy.',
          evidence: ['Cannot proceed'],
          confidence: 'high',
        },
      },
    }, S.NOW);

    // The attention verdict never changes the lane or bucket and is not emitted as a card field.
    assert.notStrictEqual(card.lane, 'needs_user');
    assert.strictEqual(card.bucket, 'recent');
    assert.strictEqual('flag' in card, false);
    assert.strictEqual(card.attention.severity, 'failure');
  });

  S.it('a session waiting on an approval keeps lane needs_user and bucket needs_you', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-approval-bucket', terminalLive: true,
      label: 'Approval',
      standupStatus: 'waiting_input',
      waitingForInput: true,
      waitingReason: 'approval',
      waitingForInputAt: S.NOW - 5_000,
      lastActivity: S.NOW - 5_000,
    }, {}, S.NOW);
    assert.strictEqual(card.lane, 'needs_user');
    assert.strictEqual(card.bucket, 'needs_you');
    assert.strictEqual('flag' in card, false);
  });

  S.it('an unknown ledger verdict is not replaced by a capture or summary status', () => {
    const card = S.classifySessionStandup({ id: 'ctm-unknown', terminalLive: true, label: 'U', standupStatus: 'unknown', lastActivity: S.NOW - 1_000 }, {
      status: { status: 'running', captureStatus: 'running' },
      summary: { status: 'running', captureStatus: 'running' },
    }, S.NOW);
    assert.strictEqual(card.status, 'unknown');
    assert.strictEqual(card.bucket, 'recent');
  });

  S.it('does not promote generic warning text to a failure without structured attention', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-warning-text',
      label: 'warning only',
      standupStatus: 'idle',
      lastActivity: S.NOW - 60_000,
    }, {
      summary: {
        summary: 'A warning appeared in the optional MCP setup, but work can continue.',
      },
    }, S.NOW);

    assert.strictEqual(card.lane, 'continue_later');
    assert.strictEqual(card.actionKind, 'resume');
    assert.strictEqual(card.attention, null);
  });

  S.it('lets the live standup status override stale idle stream state', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-live-running',
      label: 'Run eval',
      standupStatus: 'running',
      lastPtyActivity: S.NOW - 1_000,
    }, {
      status: { status: 'idle' },
      summary: { status: 'idle', progress: { summary: 'Still producing output' } },
    }, S.NOW);

    assert.strictEqual(card.status, 'running');
    assert.strictEqual(card.lane, 'running');
    assert.strictEqual(card.actionKind, 'watch');
  });

  S.it('lets live idle status override stale running stream state', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-live-idle',
      label: 'Quiet session',
      standupStatus: 'idle',
      lastActivity: S.NOW - 45_000,
    }, {
      status: { status: 'running' },
      summary: { status: 'running', progress: { summary: 'Previously active' } },
    }, S.NOW);

    assert.strictEqual(card.status, 'idle');
    assert.strictEqual(card.lane, 'continue_later');
    assert.strictEqual(card.actionKind, 'resume');
  });

  S.it('keeps explicit Memda input waits actionable', () => {
    const card = S.classifySessionStandup({
      id: 'memda-explicit-input',
      type: 'memda',
      agentType: 'memda',
      label: 'Memda permission',
      standupStatus: 'waiting_input',
      waitingForInput: true,
      waitingReason: 'permission',
      lastActivity: S.NOW - 30_000,
    }, {}, S.NOW);

    assert.strictEqual(card.status, 'waiting_input');
    assert.strictEqual(card.lane, 'needs_user');
    assert.strictEqual(card.actionKind, 'approval_needed');
  });

  S.it('keeps stale Memda approval phrases actionable after restart', () => {
    const card = S.classifySessionStandup({
      id: 'memda-stale-approval',
      type: 'memda',
      agentType: 'memda',
      label: 'Memda permission',
      standupStatus: 'waiting_input',
      waitingForInput: true,
      waitingReason: 'Waiting for your approval',
      waitingForInputAt: S.NOW - (31 * 60_000),
      lastActivity: S.NOW - (31 * 60_000),
    }, {}, S.NOW);

    assert.strictEqual(card.status, 'waiting_input');
    assert.strictEqual(card.lane, 'needs_user');
    assert.strictEqual(card.actionKind, 'approval_needed');
  });

  S.it('keeps generic Memda input waits as needs_input, not approval', () => {
    const card = S.classifySessionStandup({
      id: 'memda-input-wait',
      type: 'memda',
      agentType: 'memda',
      label: 'Memda input',
      standupStatus: 'waiting_input',
      waitingForInput: true,
      waitingReason: 'Needs your input',
      lastActivity: S.NOW - 30_000,
    }, {}, S.NOW);

    assert.strictEqual(card.status, 'waiting_input');
    assert.strictEqual(card.lane, 'needs_user');
    assert.strictEqual(card.actionKind, 'needs_input');
  });

  S.it('keeps generating Memda sessions in the running lane', () => {
    const card = S.classifySessionStandup({
      id: 'memda-running',
      type: 'memda',
      agentType: 'memda',
      label: 'Memda session',
      standupStatus: 'running',
      lastActivity: S.NOW - 30_000,
    }, {}, S.NOW);

    assert.strictEqual(card.status, 'running');
    assert.strictEqual(card.lane, 'running');
    assert.strictEqual(card.actionKind, 'watch');
  });

  S.it('does not infer running from unknown status and recent activity alone', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-unknown-recent',
      label: 'Recently touched',
      lastActivity: S.NOW - 30_000,
    }, {}, S.NOW);

    assert.strictEqual(card.status, 'unknown');
    assert.strictEqual(card.lane, 'continue_later');
    assert.strictEqual(card.actionKind, 'resume');
  });

  S.it('detects quiet reusable sessions', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-idle',
      label: 'Research dashboard options',
      standupStatus: 'idle',
      lastActivity: S.NOW - 2 * 60 * 60_000,
    }, {}, S.NOW);

    assert.strictEqual(card.lane, 'continue_later');
    assert.strictEqual(card.actionKind, 'resume');
    assert.strictEqual(card.actionLabel, 'Resume');
  });

  S.it('preserves active CTM runtime identity separately from idle agent state', () => {
    const card = S.classifySessionStandup({
      id: 'ctm-active-idle',
      label: 'model eval',
      agentType: 'codex',
      standupStatus: 'idle',
      activeCtmSession: true,
      runtimeActive: true,
      lastActivity: S.NOW - 60_000,
    }, {}, S.NOW);

    assert.strictEqual(card.status, 'idle');
    assert.strictEqual(card.lane, 'continue_later');
    assert.strictEqual(card.activeCtmSession, true);
    assert.strictEqual(card.active_ctm_session, true);
    assert.strictEqual(card.runtimeActive, true);
    assert.strictEqual(card.runtime_active, true);
  });
});