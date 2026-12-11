'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PromptSectionRegistry,
  appendPromptManifest,
  buildCodingPromptManifest,
  normalizePromptManifestSection,
} = require('../coding/prompt-section-registry');

test('PromptSectionRegistry builds stable and dynamic prompt manifest', () => {
  const registry = new PromptSectionRegistry({
    provider: 'fake',
    model: 'fake-1',
    now: () => '2026-05-22T02:00:00.000Z',
  });
  registry.add({ id: 'stable.base', kind: 'stable', source: 'test', content: 'Base policy' });
  registry.add({ id: 'dynamic.user', kind: 'dynamic', source: 'user', content: 'Do the task' });

  const manifest = registry.manifest();

  assert.match(manifest.promptManifestId, /^prompt_/);
  assert.equal(manifest.stableSectionCount, 1);
  assert.equal(manifest.dynamicSectionCount, 1);
  assert.equal(manifest.cacheBoundaryAfter, 'stable.base');
  assert.equal(manifest.sections[0].preview, 'Base policy');
  assert.equal(Object.hasOwn(manifest.sections[0], 'content'), false);
});

test('normalizePromptManifestSection redacts preview without changing content hash', () => {
  const sensitiveAssignment = ['to' + 'ken', '"abc123"'].join(' = ');
  const first = normalizePromptManifestSection({
    id: 'dynamic.context',
    cacheable: false,
    content: `${sensitiveAssignment}\nhello@example.com`,
    redactionPolicy: 'standard',
  });
  const second = normalizePromptManifestSection({
    id: 'dynamic.context',
    cacheable: false,
    content: `${sensitiveAssignment}\nhello@example.com`,
    redactionPolicy: 'standard',
  });

  assert.equal(first.hash, second.hash);
  assert.notEqual(first.hash, first.redactedHash);
  assert.match(first.preview, /\[REDACTED\]/);
  assert.match(first.preview, /\[REDACTED_EMAIL\]/);
});

test('buildCodingPromptManifest includes system, user, tool, and capability sections', () => {
  const manifest = buildCodingPromptManifest({
    provider: 'fake',
    model: 'fake-1',
    systemPrompt: 'System policy',
    userTask: 'Fix the issue',
    runtimeMode: 'agent',
    tools: [
      { name: 'read_file', description: 'Read', input_schema: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } },
    ],
    promptCapabilities: { skills: [{ name: 'test' }], mcp: { tools: [{ name: 'search' }] } },
    now: () => '2026-05-22T02:00:00.000Z',
  });

  assert.deepEqual(manifest.sections.map((section) => section.id), [
    'stable.system-prompt',
    'dynamic.user-task',
    'dynamic.tool-catalog',
    'dynamic.prompt-capabilities',
  ]);
  assert.equal(manifest.metadata.runtimeMode, 'agent');
  assert.equal(manifest.sections[2].metadata.count, 1);
});

test('appendPromptManifest persists manifest as a prompt_manifest part', () => {
  const records = [];
  const manifest = buildCodingPromptManifest({ systemPrompt: 'System', userTask: 'Task' });

  appendPromptManifest({
    appendPart(record) {
      records.push(record);
    },
  }, manifest, { sessionId: 's1', cwd: '/tmp/repo', chatSessionId: 'chat1' });

  assert.equal(records.length, 1);
  assert.equal(records[0].partType, 'prompt_manifest');
  assert.equal(records[0].sessionId, 's1');
  assert.equal(records[0].data.promptManifestId, manifest.promptManifestId);
});
