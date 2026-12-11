'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const modelPath = path.resolve(__dirname, '../public/js/turn-step-model.js');

function loadModel() {
  delete require.cache[modelPath];
  return require(modelPath);
}

test('reasoning owns following tools and its span includes observed tool completion', () => {
  const Steps = loadModel();
  const model = Steps.normalizeRun([
    { kind: 'reasoning', label: 'Reasoning', text: 'Inspect the renderer.', startAt: '2026-07-12T10:00:00.000Z' },
    {
      kind: 'tool', id: 'tool-1', label: 'run_shell', status: 'done',
      startAt: '2026-07-12T10:00:05.000Z', endAt: '2026-07-12T10:00:25.000Z', durationMs: 20000,
    },
  ], { turnEndAt: '2026-07-12T10:00:25.000Z' });

  assert.equal(model.cards.length, 1);
  assert.equal(model.cards[0].tools.length, 1);
  assert.equal(model.cards[0].durationMs, 25000, 'card spans reasoning start through tool completion');
  assert.equal(model.cards[0].timingSource, 'observed');
  assert.equal(model.cards[0].tools[0].durationMs, 20000);
  assert.equal(model.cards[0].tools[0].timingSource, 'reported');
  assert.deepEqual(model.counts, { reasoning: 1, progress: 0, tools: 1, cards: 1 });
});

test('tools attach to the nearest preceding reasoning or progress card', () => {
  const Steps = loadModel();
  const model = Steps.normalizeRun([
    { kind: 'reasoning', text: 'Plan.', startAt: 1000 },
    { kind: 'tool', id: 'a', label: 'read_file', status: 'done', startAt: 2000, endAt: 4000 },
    { kind: 'progress', text: 'The file confirms the path.', startAt: 5000 },
    { kind: 'tool', id: 'b', label: 'run_shell', status: 'done', startAt: 6000, endAt: 9000 },
  ], { turnEndAt: 9000 });

  assert.equal(model.cards.length, 2);
  assert.deepEqual(model.cards.map((card) => card.tools.map((tool) => tool.id)), [['a'], ['b']]);
  assert.deepEqual(model.counts, { reasoning: 1, progress: 1, tools: 2, cards: 2 });
});

test('leading tools are retained in one explicit tools-only card', () => {
  const Steps = loadModel();
  const model = Steps.normalizeRun([
    { kind: 'tool', id: 'a', label: 'read_file', status: 'done', startAt: 1000, endAt: 2000 },
    { kind: 'tool', id: 'b', label: 'grep_files', status: 'done', startAt: 2500, endAt: 3500 },
    { kind: 'reasoning', text: 'Now interpret the result.', startAt: 4000 },
  ], { turnEndAt: 5000 });

  assert.equal(model.cards.length, 2);
  assert.equal(model.cards[0].synthetic, true);
  assert.equal(model.cards[0].label, 'Tools');
  assert.deepEqual(model.cards[0].tools.map((tool) => tool.id), ['a', 'b']);
  assert.equal(model.cards[1].kind, 'reasoning');
});

test('running work uses live elapsed time without claiming an observed completion', () => {
  const Steps = loadModel();
  const model = Steps.normalizeRun([
    { kind: 'reasoning', text: 'Run the suite.', startAt: 1000 },
    { kind: 'tool', id: 'test', label: 'run_shell', status: 'working', startAt: 2000 },
  ], { nowMs: 8000 });

  assert.equal(model.cards[0].status, 'running');
  assert.equal(model.cards[0].durationMs, 7000);
  assert.equal(model.cards[0].timingSource, 'live');
  assert.equal(model.cards[0].tools[0].durationMs, 6000);
  assert.equal(model.cards[0].tools[0].timingSource, 'live');
});

test('missing timing remains unavailable instead of becoming a guessed zero', () => {
  const Steps = loadModel();
  const model = Steps.normalizeRun([
    { kind: 'reasoning', text: 'Legacy reasoning without timestamps.' },
    { kind: 'tool', id: 'legacy', label: 'read_file', status: 'done' },
  ]);
  const html = Steps.renderGroupHtml(model, {
    renderReasoning: (card) => card.text,
    renderTool: (tool) => tool.label,
  });

  assert.equal(model.cards[0].durationMs, null);
  assert.equal(model.cards[0].timingSource, 'unavailable');
  assert.match(html, /Duration unavailable/);
  assert.doesNotMatch(html, />0(?:\.0)?s</, 'unknown timing must not be displayed as zero seconds');
});

test('blank DOM duration attributes remain unavailable instead of becoming zero', () => {
  const Steps = loadModel();
  const model = Steps.normalizeRun([
    { kind: 'tool', id: 'legacy-dom', label: 'read_file', status: 'done', durationMs: '' },
  ]);

  assert.equal(model.cards[0].tools[0].durationMs, null);
  assert.equal(model.cards[0].tools[0].timingSource, 'unavailable');
});

test('renderer exposes unambiguous counts, timing provenance, and collapsed nested tools', () => {
  const Steps = loadModel();
  const model = Steps.normalizeRun([
    { kind: 'reasoning', text: 'Inspect.', startAt: 1000 },
    { kind: 'tool', id: 'read', label: 'read_file', status: 'done', startAt: 2000, endAt: 3000 },
    { kind: 'progress', text: 'Verify.', startAt: 4000 },
    { kind: 'tool', id: 'test', label: 'run_shell', status: 'error', startAt: 5000, endAt: 7000 },
  ], { turnEndAt: 7000, roleLabel: 'Memda' });
  const html = Steps.renderGroupHtml(model, {
    renderReasoning: (card) => '<p>' + card.text + '</p>',
    renderTool: (tool) => '<div data-tool="' + tool.id + '">' + tool.label + '</div>',
  });

  assert.match(html, /agent-step-group/);
  assert.match(html, /Memda/);
  assert.match(html, /1 reasoning/);
  assert.match(html, /1 progress/);
  assert.match(html, /2 tools/);
  assert.equal((html.match(/agent-step-card/g) || []).length, 2);
  assert.equal((html.match(/agent-step-tools/g) || []).length, 2);
  assert.match(html, /data-timing-source="observed"/);
  assert.match(html, /<details class="agent-step-tools"/);
  assert.match(html, /data-tool="test"/);
});

test('progress narration is headerless and keeps timing as inline metadata', () => {
  const Steps = loadModel();
  const model = Steps.normalizeRun([
    { kind: 'progress', text: 'Inspecting the current state.', startAt: 1000 },
  ], { turnEndAt: 3000 });
  const html = Steps.renderGroupHtml(model, { renderReasoning: (card) => card.text });
  assert.equal(model.cards[0].label, '');
  assert.doesNotMatch(html, /agent-step-label[^>]*>Progress</);
  assert.match(html, /agent-step-meta/);
});
