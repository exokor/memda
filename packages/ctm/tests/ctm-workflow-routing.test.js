'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeWorkflowMatch,
  buildWorkflowQueueItem,
  matchStructuredPrompt,
  queueWorkflowRoute,
  recordWorkflowOutcome,
  dispatchWorkflowQueueItem,
} = require('../lib/ctm-workflow-routing');

test('CTM workflow matching fails closed on incomplete Memda responses', () => {
  assert.deepEqual(normalizeWorkflowMatch(null), { action: 'none', matched: false });
  assert.deepEqual(normalizeWorkflowMatch({ match: { matched: true, confidence: 0.92 } }), { action: 'none', matched: false });
  assert.deepEqual(normalizeWorkflowMatch({ match: { matched: true, workflow: { id: 'wf_fix', name: 'Fix' }, confidence: 0.92 }, decision: 'bogus' }), { action: 'none', matched: false });
});

test('structured prompt preflight uses Memda as the matching owner', async () => {
  const calls = [];
  const result = await matchStructuredPrompt({
    sessionId: 'session-1', prompt: 'Fix the flaky test',
    getSession: () => ({ id: 'session-1', cmd: '/opt/homebrew/bin/codex', cwd: '/tmp/repo' }),
    requestMemdaData: async (pathname, options) => {
      calls.push({ pathname, options });
      return { match: { matched: true, workflow: { id: 'wf_fix', name: 'Quick fix' }, confidence: 0.8, source: 'embedding' }, decision: 'suggest' };
    },
    decisionId: 'decision-1',
  });
  assert.equal(result.action, 'suggest');
  assert.equal(result.decisionId, 'decision-1');
  assert.equal(calls[0].pathname, '/api/models/workflows/dry-run');
  assert.deepEqual(calls[0].options.body, { prompt: 'Fix the flaky test', sessionId: 'session-1' });
});

test('structured prompt preflight recognizes the command-backed shape of live coding sessions', async () => {
  const result = await matchStructuredPrompt({
    sessionId: 'session-1', prompt: 'Fix the flaky test',
    getSession: () => ({ id: 'session-1', cmd: '/usr/local/bin/claude', cwd: '/tmp/repo' }),
    requestMemdaData: async () => ({
      match: {
        matched: true,
        workflow: { id: 'wf_fix', name: 'Quick fix' },
        confidence: 0.8,
        source: 'embedding',
      },
      decision: 'suggest',
    }),
  });

  assert.equal(result.action, 'suggest');
  assert.equal(result.workflowId, 'wf_fix');
});

test('structured prompt preflight still rejects non-coding terminal sessions', async () => {
  await assert.rejects(() => matchStructuredPrompt({
    sessionId: 'session-1', prompt: 'Run the report',
    getSession: () => ({ id: 'session-1', cmd: '/bin/zsh', cwd: '/tmp/repo' }),
    requestMemdaData: async () => ({ match: null }),
  }), (error) => error.status === 409
    && /coding-agent sessions/.test(error.message));
});

test('structured prompt preflight fails closed when the Memda owner is unavailable', async () => {
  await assert.rejects(() => matchStructuredPrompt({
    sessionId: 'session-1', prompt: 'Fix the flaky test',
    getSession: () => ({ id: 'session-1', type: 'codex', cwd: '/tmp/repo' }),
    requestMemdaData: async () => { throw new Error('Memda unavailable'); },
  }), /Memda unavailable/);
});

test('accepted workflow suggestions append one provenance-preserving queue item', async () => {
  const appended = [];
  const ownerCalls = [];
  const result = await queueWorkflowRoute({
    sessionId: 'session-1', prompt: 'Fix the flaky test', workflowId: 'wf_fix', confirmed: true,
    decisionId: 'decision-1', queueItemId: 'draft-1',
    getSession: () => ({ id: 'session-1', cmd: '/usr/local/bin/claude', cwd: '/tmp/repo' }),
    requestMemdaData: async (pathname, options) => {
      ownerCalls.push({ pathname, options });
      if (pathname.endsWith('/dry-run')) return { match: { matched: true, workflow: { id: 'wf_fix', name: 'Quick fix' }, confidence: 0.8, source: 'embedding' }, decision: 'suggest' };
      return { ok: true };
    },
    setupQueue: () => {},
    queueEngine: { appendItems: (sessionId, payload) => { appended.push({ sessionId, payload }); return { status: 'running' }; } },
  });
  assert.equal(result.action, 'queued');
  assert.equal(appended.length, 1);
  assert.equal(appended[0].payload.items[0].id, 'draft-1');
  assert.equal(appended[0].payload.items[0].metadata.origin, 'ctm-workflow-router');
  assert.equal(appended[0].payload.items[0].metadata.decisionId, 'decision-1');
  assert.equal(ownerCalls[1].pathname, '/api/models/workflows/wf_fix/launch');
  assert.equal(ownerCalls[1].options.body.outcome, 'accepted');
});

test('accepted workflow suggestions fail closed when the owner match has changed', async () => {
  let appendCount = 0;
  await assert.rejects(() => queueWorkflowRoute({
    sessionId: 'session-1', prompt: 'Fix the flaky test', workflowId: 'wf_fix', confirmed: true,
    decisionId: 'decision-1', queueItemId: 'draft-1',
    getSession: () => ({ id: 'session-1', type: 'codex', cwd: '/tmp/repo' }),
    requestMemdaData: async () => ({
      match: {
        matched: true,
        workflow: { id: 'wf_investigate', name: 'Investigate' },
        confidence: 0.82,
        source: 'embedding',
      },
      decision: 'suggest',
    }),
    setupQueue: () => {},
    queueEngine: { appendItems: () => { appendCount += 1; } },
  }), (error) => error.status === 409 && /match changed/.test(error.message));
  assert.equal(appendCount, 0);
});

test('dismissed workflow suggestions are revalidated before recording the outcome', async () => {
  const ownerCalls = [];
  const result = await recordWorkflowOutcome({
    sessionId: 'session-1', prompt: 'Fix the flaky test', workflowId: 'wf_fix',
    outcome: 'dismissed', decisionId: 'decision-1',
    getSession: () => ({ id: 'session-1', type: 'codex', cwd: '/tmp/repo' }),
    requestMemdaData: async (pathname, options) => {
      ownerCalls.push({ pathname, options });
      if (pathname.endsWith('/dry-run')) return {
        match: { matched: true, workflow: { id: 'wf_fix', name: 'Quick fix' }, confidence: 0.8, source: 'embedding' },
        decision: 'suggest',
      };
      return { ok: true, outcome: 'dismissed' };
    },
  });

  assert.equal(result.outcome, 'dismissed');
  assert.equal(result.match.workflowId, 'wf_fix');
  assert.equal(ownerCalls[1].pathname, '/api/models/workflows/wf_fix/launch');
  assert.deepEqual(ownerCalls[1].options.body, {
    outcome: 'dismissed', decisionId: 'decision-1', source: 'ctm-native',
  });
});

test('workflow queue transport starts the owner workflow API', async () => {
  const calls = [];
  const result = await dispatchWorkflowQueueItem({
    sessionId: 'session-1', item: buildWorkflowQueueItem({ sessionId: 'session-1', workflowId: 'wf_fix',
      workflowName: 'Quick fix', prompt: 'Fix it', confidence: 0.9, source: 'embedding', routeMode: 'auto',
      cwd: '/tmp/repo', decisionId: 'decision-transport' }),
    requestMemdaData: async (pathname, options) => { calls.push({ pathname, options }); return { runId: 'run-1' }; },
  });
  assert.equal(result.runId, 'run-1');
  assert.equal(calls[0].pathname, '/api/models/workflows/wf_fix/runs');
  assert.equal(calls[0].options.body.trigger, 'ctm-native');
  assert.equal(calls[0].options.body.decisionId, 'decision-transport');
});

test('CTM workflow matching preserves an eligible suggestion without escalating it', () => {
  assert.deepEqual(normalizeWorkflowMatch({
    match: { matched: true, workflow: { id: 'wf_fix', name: 'Quick fix' }, confidence: 0.79, source: 'embedding' },
    decision: 'suggest', resolutions: [{ nodeId: 'fix', model: 'gpt-5.5-codex' }],
  }), {
    action: 'suggest', matched: true, workflowId: 'wf_fix', workflowName: 'Quick fix',
    confidence: 0.79, source: 'embedding', resolutions: [{ nodeId: 'fix', model: 'gpt-5.5-codex' }],
  });
});

test('workflow queue items carry routing provenance and the original prompt', () => {
  const item = buildWorkflowQueueItem({
    sessionId: 'session-1', workflowId: 'wf_fix', workflowName: 'Quick fix', prompt: 'Fix the flaky test',
    confidence: 0.91, source: 'embedding', routeMode: 'accepted-suggestion', cwd: '/tmp/repo', now: 123,
  });
  assert.equal(item.type, 'inline');
  assert.equal(item.title, 'Workflow: Quick fix');
  assert.equal(item.text, 'Fix the flaky test');
  assert.equal(item.createdAt, 123);
  assert.deepEqual(item.metadata, {
    origin: 'ctm-workflow-router', ctmSessionId: 'session-1', workflowId: 'wf_fix', workflowName: 'Quick fix',
    originalPrompt: 'Fix the flaky test', confidence: 0.91, matchSource: 'embedding',
    routeMode: 'accepted-suggestion', cwd: '/tmp/repo',
  });
});
