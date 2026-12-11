'use strict';

const { afterEach, test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const prompts = require('../api-prompts');

afterEach(() => {
  prompts.setHarvestRunner(null);
});

function callPromptApi(pathname, { method = 'POST', body = null } = {}) {
  return new Promise(resolve => {
    const req = body === null ? Readable.from([]) : Readable.from([JSON.stringify(body)]);
    req.method = method;
    const res = {
      status: 0,
      body: '',
      writeHead(status) {
        this.status = status;
      },
      end(value) {
        this.body = value || '';
        resolve({ status: this.status, body: this.body ? JSON.parse(this.body) : null });
      },
    };
    prompts.handlePromptApi(req, res, new URL(`http://ctm.test${pathname}`));
  });
}

test('harvest mutation endpoints invoke their DB-owner operations with existing response shapes', async () => {
  const calls = [];
  prompts.setHarvestRunner(async (op, payload) => {
    calls.push({ op, payload });
    return { op, ok: true };
  });

  const preview = await callPromptApi('/api/harvest/preview', { method: 'GET' });
  const harvest = await callPromptApi('/api/harvest', {
    body: { scope: 'incremental', maxDays: 7, projectFilter: '/tmp/project' },
  });
  const outcome = await callPromptApi('/api/prompt-executions/42/outcome', {
    body: { outcome: 'success', notes: 'completed' },
  });
  const lifecycle = await callPromptApi('/api/lifecycle/refresh');
  const effectiveness = await callPromptApi('/api/effectiveness/update');

  assert.deepEqual(preview, { status: 200, body: { op: 'getPromptHarvestPreview', ok: true } });
  assert.deepEqual(harvest, { status: 200, body: { op: 'runPromptHarvest', ok: true } });
  assert.deepEqual(outcome, { status: 200, body: { ok: true } });
  assert.deepEqual(lifecycle, { status: 200, body: { op: 'refreshPromptLifecycle', ok: true } });
  assert.deepEqual(effectiveness, { status: 200, body: { op: 'updatePromptEffectiveness', ok: true } });
  assert.deepEqual(calls, [
    { op: 'getPromptHarvestPreview', payload: {} },
    {
      op: 'runPromptHarvest',
      payload: {
        options: { scope: 'incremental', maxDays: 7, projectFilter: '/tmp/project' },
      },
    },
    {
      op: 'setPromptExecutionOutcome',
      payload: { executionId: 42, outcome: 'success', notes: 'completed' },
    },
    { op: 'refreshPromptLifecycle', payload: { options: {} } },
    { op: 'updatePromptEffectiveness', payload: {} },
  ]);
});

test('harvest mutation endpoints preserve their existing error status when the owner is unavailable', async () => {
  const cases = [
    ['/api/harvest/preview', null, 500, 'GET'],
    ['/api/harvest', { scope: 'incremental' }, 500],
    ['/api/prompt-executions/42/outcome', { outcome: 'success' }, 500],
    ['/api/lifecycle/refresh', null, 500],
    ['/api/effectiveness/update', null, 500],
  ];

  for (const [pathname, body, status, method] of cases) {
    const response = await callPromptApi(pathname, { body, method });
    assert.equal(response.status, status, pathname);
    assert.deepEqual(response.body, {
      error: 'Prompt harvest worker is unavailable',
      code: 'CTM_PROMPT_HARVEST_WORKER_UNAVAILABLE',
    });
  }
});
