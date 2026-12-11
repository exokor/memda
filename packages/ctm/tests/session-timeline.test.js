'use strict';

const assert = require('assert');
const { test } = require('node:test');

const {
  collectTimelineStreamEvents,
  dedupeTimelineEvents,
  resolveSessionTimelineIdentity,
} = require('../lib/session-timeline');
const {
  mergeTimelineSummaries,
  summarizeMessagesForTimeline,
} = require('../lib/session-timeline-summary');

test('resolveSessionTimelineIdentity expands CTM id into DB and runtime agent ids', () => {
  const sessions = new Map([
    ['ctm-live', {
      _claudeSessionId: 'agent-runtime',
      _providerResumeId: 'resume-runtime',
    }],
  ]);
  const dbModule = {
    getSessionIdentity(id) {
      assert.equal(id, 'ctm-live');
      return {
        requested_id: 'ctm-live',
        ctm_session_id: 'ctm-live',
        agent_session_ids: ['agent-db-old', 'agent-db-new'],
        primary_agent_session_id: 'agent-db-new',
      };
    },
    getSessionConversationSourceIds(id, opts) {
      assert.equal(id, 'ctm-live');
      assert.equal(opts.includeCtmFallback, true);
      return ['agent-db-old', 'agent-db-new', 'ctm-live'];
    },
  };

  const identity = resolveSessionTimelineIdentity('ctm-live', { dbModule, sessions });

  assert.equal(identity.requestedId, 'ctm-live');
  assert.equal(identity.ctmSessionId, 'ctm-live');
  assert.deepEqual(identity.agentSessionIds, [
    'agent-db-old',
    'agent-db-new',
    'agent-runtime',
    'resume-runtime',
  ]);
  assert.deepEqual(identity.streamLookupIds, [
    'ctm-live',
    'agent-db-old',
    'agent-db-new',
    'agent-runtime',
    'resume-runtime',
  ]);
  assert.deepEqual(identity.conversationSourceIds, [
    'agent-db-old',
    'agent-db-new',
    'ctm-live',
    'agent-runtime',
    'resume-runtime',
  ]);
});

test('collectTimelineStreamEvents queries every resolved lookup id and dedupes events', () => {
  const identity = {
    streamLookupIds: ['ctm-live', 'agent-old', 'agent-current'],
  };
  const seen = [];
  const events = collectTimelineStreamEvents(identity, {
    limit: 10,
    getRecentEvents(id) {
      seen.push(id);
      if (id === 'ctm-live') return [];
      if (id === 'agent-old') {
        return [
          {
            type: 'assistant',
            timestamp: Date.parse('2026-05-16T08:00:00Z'),
            data: { text: 'Old cached tail.' },
            eventId: 'agent-old:assistant:1',
          },
        ];
      }
      return [
        {
          type: 'user',
          timestamp: Date.parse('2026-05-16T09:10:25Z'),
          data: { text: '$tl-commit and merge to main' },
          eventId: 'agent-current:user:1',
        },
        {
          type: 'user',
          timestamp: Date.parse('2026-05-16T09:10:25Z'),
          data: { text: '$tl-commit and merge to main' },
          eventId: 'agent-current:user:1',
        },
      ];
    },
  });

  assert.deepEqual(seen, ['ctm-live', 'agent-old', 'agent-current']);
  assert.deepEqual(events.map(e => e.data.text), [
    'Old cached tail.',
    '$tl-commit and merge to main',
  ]);
});

test('dedupeTimelineEvents falls back to role timestamp text when event id is missing', () => {
  const events = dedupeTimelineEvents([
    {
      type: 'user',
      timestamp: Date.parse('2026-05-16T09:10:25Z'),
      data: { text: 'same prompt' },
    },
    {
      role: 'user',
      timestamp: '2026-05-16T09:10:25.000Z',
      text: 'same prompt',
    },
    {
      type: 'assistant',
      timestamp: Date.parse('2026-05-16T09:10:26Z'),
      data: { text: 'answer' },
    },
  ]);

  assert.deepEqual(events.map(e => e.data?.text || e.text), ['same prompt', 'answer']);
});

test('summarizeMessagesForTimeline turns conversation messages into standup summary fields', () => {
  const summary = summarizeMessagesForTimeline([
    { role: 'user', text: 'continue', timestamp: '2026-05-16T09:00:00.000Z' },
    { role: 'user', text: 'Fix the stale conversation card architecture.', timestamp: '2026-05-16T09:10:25.000Z' },
    { role: 'assistant', text: 'I wired cards to the canonical timeline.', timestamp: '2026-05-16T09:11:25.000Z' },
  ], {
    sessionId: 'ctm-live',
    ctmSessionId: 'ctm-live',
    agentSessionId: 'agent-current',
    source: 'conversation-cache+stream-tail',
    freshness: 'hot-tail',
  });

  assert.equal(summary.ctmSessionId, 'ctm-live');
  assert.equal(summary.agentSessionId, 'agent-current');
  assert.equal(summary.lastPrompt, 'Fix the stale conversation card architecture.');
  assert.equal(summary.currentTask.text, 'Fix the stale conversation card architecture.');
  assert.equal(summary.currentTask.source, 'conversation-cache+stream-tail');
  assert.equal(summary.currentTask.freshness, 'hot-tail');
  assert.equal(summary.progress.summary, 'I wired cards to the canonical timeline.');
  assert.equal(summary.recentTurns.length, 3);
});

test('summarizeMessagesForTimeline orders unsorted conversation messages before choosing latest fields', () => {
  const summary = summarizeMessagesForTimeline([
    { role: 'user', text: 'Older prompt', timestamp: '2026-05-16T09:00:00.000Z' },
    { role: 'assistant', text: 'Newer answer', timestamp: '2026-05-16T09:12:00.000Z' },
    { role: 'user', text: 'Newest prompt from import tail.', timestamp: '2026-05-16T09:10:00.000Z' },
  ], {
    sessionId: 'ctm-unsorted',
    ctmSessionId: 'ctm-unsorted',
  });

  assert.equal(summary.lastPrompt, 'Newest prompt from import tail.');
  assert.equal(summary.progress.summary, 'Newer answer');
  assert.deepEqual(summary.recentTurns.map(turn => turn.text), [
    'Older prompt',
    'Newest prompt from import tail.',
    'Newer answer',
  ]);
});

test('mergeTimelineSummaries preserves fresh AI task but accepts newer durable progress', () => {
  const hot = {
    sessionId: 'agent-current',
    ctmSessionId: 'ctm-live',
    aiSummary: { status: 'fresh', updatedAt: Date.parse('2026-05-16T09:12:00.000Z'), text: 'Clean up timeline architecture.' },
    currentTask: {
      text: 'Clean up timeline architecture.',
      source: 'ai-summary',
      freshness: 'fresh',
      timestamp: Date.parse('2026-05-16T09:10:00.000Z'),
      updatedAt: Date.parse('2026-05-16T09:12:00.000Z'),
      promptTimestamp: Date.parse('2026-05-16T09:10:00.000Z'),
    },
    latestPrompt: {
      text: 'Review timeline architecture.',
      timestamp: Date.parse('2026-05-16T09:10:00.000Z'),
      updatedAt: Date.parse('2026-05-16T09:10:00.000Z'),
    },
    progress: { summary: 'Older stream progress.', updatedAt: Date.parse('2026-05-16T09:11:00.000Z') },
    lastActivity: Date.parse('2026-05-16T09:11:00.000Z'),
  };
  const timeline = summarizeMessagesForTimeline([
    { role: 'user', text: 'Review timeline architecture.', timestamp: '2026-05-16T09:10:00.000Z' },
    { role: 'assistant', text: 'New durable progress after the final import.', timestamp: '2026-05-16T09:13:00.000Z' },
  ], {
    sessionId: 'ctm-live',
    ctmSessionId: 'ctm-live',
    source: 'conversation-cache',
    freshness: 'durable',
  });

  const merged = mergeTimelineSummaries(hot, timeline);

  assert.equal(merged.currentTask.text, 'Clean up timeline architecture.');
  assert.equal(merged.currentTask.source, 'ai-summary');
  assert.equal(merged.progress.summary, 'New durable progress after the final import.');
  assert.equal(merged.lastActivity, Date.parse('2026-05-16T09:13:00.000Z'));
});

test('mergeTimelineSummaries lets newer conversation prompt repair stale stream card', () => {
  const hot = {
    sessionId: 'agent-current',
    ctmSessionId: 'ctm-live',
    lastPrompt: 'Old prompt',
    currentTask: {
      text: 'Old prompt',
      source: 'latest-prompt',
      freshness: 'fallback',
      timestamp: Date.parse('2026-05-16T09:00:00.000Z'),
      updatedAt: Date.parse('2026-05-16T09:00:00.000Z'),
      promptTimestamp: Date.parse('2026-05-16T09:00:00.000Z'),
    },
    latestPrompt: {
      text: 'Old prompt',
      timestamp: Date.parse('2026-05-16T09:00:00.000Z'),
      updatedAt: Date.parse('2026-05-16T09:00:00.000Z'),
    },
    progress: { summary: null, updatedAt: 0 },
    lastActivity: Date.parse('2026-05-16T09:00:00.000Z'),
  };
  const timeline = summarizeMessagesForTimeline([
    { role: 'user', text: 'refactor the parser and add tests.', timestamp: '2026-05-16T09:10:25.000Z' },
  ], {
    sessionId: 'ctm-live',
    ctmSessionId: 'ctm-live',
    source: 'conversation-cache',
    freshness: 'durable',
  });

  const merged = mergeTimelineSummaries(hot, timeline);

  assert.equal(merged.lastPrompt, 'refactor the parser and add tests.');
  assert.equal(merged.currentTask.text, 'refactor the parser and add tests.');
  assert.equal(merged.currentTask.source, 'conversation-cache');
});
