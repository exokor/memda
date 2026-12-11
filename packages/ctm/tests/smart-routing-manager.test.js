'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const routing = require('../lib/smart-routing-manager');

test('normalizes auto routing modes and agent filters', () => {
  assert.equal(routing.normalizeAutoRoutingMode('option-4'), 'manager');
  assert.equal(routing.normalizeAutoRoutingMode('session-agents'), 'agents');
  assert.equal(routing.normalizeAutoRoutingMode('models-agents'), 'mixed');
  assert.equal(routing.normalizeAutoRoutingMode('unknown'), 'models');
  assert.equal(routing.normalizeAgentFilter('memda'), 'memda');
  assert.equal(routing.normalizeAgentFilter('Codex'), 'codex');
  assert.equal(routing.normalizeAgentFilter('any'), '');
});

test('extracts explicit requested agent from prompt text', () => {
  assert.equal(routing.extractPromptAgentFilter('@codex fix the failing tests'), 'codex');
  assert.equal(routing.extractPromptAgentFilter('route to Claude and inspect the logs'), 'claude');
  assert.equal(routing.extractPromptAgentFilter('ask memda to summarize this'), 'memda');
  assert.equal(routing.extractPromptAgentFilter('fix the failing tests'), '');
});

test('selects the available session that best matches summary context', () => {
  const now = Date.now();
  const decision = routing.selectSmartRoutingSession({
    prompt: 'continue the postgres migration tests',
    intent: { mode: 'manager' },
    nowMs: now,
    sessions: [
      {
        id: 'codex-1',
        agentType: 'codex',
        title: 'Routing manager UI',
        summary: 'Working on Memda model picker controls',
        dispatchable: true,
        lastActivity: now - 1000,
      },
      {
        id: 'claude-1',
        agentType: 'claude',
        title: 'Postgres storage migration',
        summary: 'Debugging postgres migration test failures and SQLite parity checks',
        dispatchable: true,
        lastActivity: now - 100000,
      },
    ],
  });
  assert.equal(decision.routed, true);
  assert.equal(decision.targetSession.id, 'claude-1');
  assert.equal(decision.confidence, 'high');
});

test('honors explicit agent filters before scoring', () => {
  const now = Date.now();
  const decision = routing.selectSmartRoutingSession({
    prompt: 'codex routing manager UI picker',
    intent: { mode: 'manager', agentType: 'codex' },
    nowMs: now,
    sessions: [
      {
        id: 'codex-1',
        agentType: 'codex',
        title: 'Routing manager UI',
        summary: 'Working on Memda model picker controls',
        dispatchable: true,
        lastActivity: now - 1000,
      },
      {
        id: 'claude-1',
        agentType: 'claude',
        title: 'Postgres storage migration',
        summary: 'Debugging postgres migration test failures',
        dispatchable: true,
        lastActivity: now,
      },
    ],
  });
  assert.equal(decision.routed, true);
  assert.equal(decision.targetSession.id, 'codex-1');
  assert.equal(decision.agentType, 'codex');
});

test('low-confidence routing asks before dispatching', () => {
  const now = Date.now();
  const decision = routing.selectSmartRoutingSession({
    prompt: 'asdf qwerty',
    intent: { mode: 'manager' },
    nowMs: now,
    sessions: [
      {
        id: 'codex-1',
        agentType: 'codex',
        title: 'Routing manager UI',
        summary: 'Working on Memda picker controls',
        dispatchable: true,
        lastActivity: now - 1000,
      },
    ],
  });
  assert.equal(decision.routed, false);
  assert.equal(decision.code, 'route_needs_confirmation');
  assert.equal(decision.confidence, 'low');
});

test('word-boundary scoring does not treat substring matches as confidence', () => {
  const now = Date.now();
  const score = routing.scoreSmartRoutingSession('api', {
    id: 'rapid-ui',
    agentType: 'codex',
    title: 'rapid ui work',
    summary: 'Polishing layout details',
    dispatchable: true,
    lastActivity: now,
  }, { nowMs: now });
  assert.ok(score < 18);

  const decision = routing.selectSmartRoutingSession({
    prompt: 'api',
    intent: { mode: 'manager' },
    nowMs: now,
    sessions: [{
      id: 'rapid-ui',
      agentType: 'codex',
      title: 'rapid ui work',
      summary: 'Polishing layout details',
      dispatchable: true,
      lastActivity: now,
    }],
  });
  assert.equal(decision.routed, false);
  assert.equal(decision.code, 'route_needs_confirmation');
});

test('short follow-ups stick to the last routed target', () => {
  const now = Date.now();
  const decision = routing.selectSmartRoutingSession({
    prompt: 'continue',
    intent: { mode: 'manager' },
    nowMs: now,
    lastRoutedTarget: { sessionId: 'claude-1', at: now - 1000 },
    sessions: [
      {
        id: 'codex-1',
        agentType: 'codex',
        title: 'Most recent unrelated session',
        summary: 'Working on something else',
        dispatchable: true,
        lastActivity: now,
      },
      {
        id: 'claude-1',
        agentType: 'claude',
        title: 'Prior routed session',
        summary: 'Debugging postgres migration tests',
        dispatchable: true,
        lastActivity: now - 100000,
      },
    ],
  });
  assert.equal(decision.routed, true);
  assert.equal(decision.code, 'route_selected_sticky');
  assert.equal(decision.targetSession.id, 'claude-1');
  assert.equal(decision.confidence, 'high');
});

test('returns no-route feedback when no scoped session is available', () => {
  const decision = routing.selectSmartRoutingSession({
    prompt: 'ask codex to continue',
    intent: { mode: 'manager' },
    sessions: [
      {
        id: 'codex-1',
        agentType: 'codex',
        title: 'Codex paused',
        summary: 'Waiting for approval',
        dispatchable: false,
        unavailableReason: 'Session is waiting for approval.',
      },
    ],
  });
  assert.equal(decision.routed, false);
  assert.equal(decision.code, 'no_available_session_for_agent');
  assert.match(decision.reason, /codex/);
});
