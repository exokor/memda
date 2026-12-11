'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  buildNarrativePrompt,
  createDailySummaryGenerateFn,
} = require('../memory/daily-summary-generator');

function memories() {
  return [
    {
      id: 'journal-1', memory_type: 'coding_journal', subject: 'session-one',
      content: '# Journal\nFixed the parser race and ran 42 tests.',
      metadata: JSON.stringify({ repoKey: '/repo', terminalStatus: 'done' }),
      timestamp: '2026-07-16T10:00:00.000Z',
    },
    {
      id: 'noise', memory_type: 'observation', content: 'email body must not enter coding narrative',
      timestamp: '2026-07-16T11:00:00.000Z',
    },
  ];
}

test('real daily summary generator calls provider with a bounded narrative prompt over journals only', async () => {
  let request;
  const generate = createDailySummaryGenerateFn({
    client: {
      type: 'fake',
      async chat(input) { request = input; return { content: 'Today the parser race was fixed and verified by 42 tests.' }; },
    },
    model: 'fake-model',
  });

  const result = await generate(memories(), { memory_count: 99 });

  assert.equal(result.text, 'Today the parser race was fixed and verified by 42 tests.');
  assert.equal(result.generated, true);
  assert.equal(result.journalCount, 1);
  assert.equal(request.model, 'fake-model');
  assert.match(JSON.stringify(request.messages), /parser race/);
  assert.doesNotMatch(JSON.stringify(request.messages), /email body/);
  assert.ok(JSON.stringify(request.messages).length < 20_000);
});

test('provider error returns an observable deterministic journal narrative fallback', async () => {
  const generate = createDailySummaryGenerateFn({
    client: { type: 'fake', async chat() { throw new Error('fixture provider down'); } },
    model: 'fake-model',
  });

  const result = await generate(memories(), {});

  assert.equal(result.generated, false);
  assert.match(result.error, /fixture provider down/);
  assert.match(result.text, /parser race/i);
  assert.doesNotMatch(result.text, /99 total memories|email body/);
});

test('overflow budgets newest journal evidence first while preserving chronological prompt order', () => {
  const journals = Array.from({ length: 20 }, (_, index) => ({
    id: `journal-${String(index).padStart(2, '0')}`,
    memory_type: 'coding_journal',
    subject: `session-${String(index).padStart(2, '0')}`,
    content: `${index === 0 ? 'OLDEST-EVIDENCE' : index === 19 ? 'NEWEST-EVIDENCE' : `middle-${index}`} ${'x'.repeat(1500)}`,
    timestamp: `2026-07-16T${String(index).padStart(2, '0')}:00:00.000Z`,
  }));

  const prompt = buildNarrativePrompt(journals);

  assert.ok(prompt.length <= 16_000);
  assert.doesNotMatch(prompt, /OLDEST-EVIDENCE/, 'oldest evidence must be evicted first');
  assert.match(prompt, /NEWEST-EVIDENCE/, 'newest evidence must survive prompt budgeting');
  const includedSessions = prompt.split('\n').slice(1).map((line) => JSON.parse(line).session);
  assert.deepEqual(includedSessions, [...includedSessions].sort(), 'selected entries must remain chronological');
});

test('reflect scheduler worker supplies the real daily summary generateFn', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'scheduler-worker-jobs.js'), 'utf8');
  assert.match(source, /case 'reflect':[\s\S]{0,500}createDailySummaryGenerateFn/);
  assert.match(source, /reflect\.runOnce[\s\S]{0,300}generateFn/);
});
