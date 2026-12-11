'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { planStructuredOmission, rewriteJsonlOmitting } = require('../lib/jsonl-structured-omission');

test('structured omission removes exact records and explicit descendants without text matching', () => {
  const rows = [
    { uuid: 'keep-1', message: { content: 'same secret words' } },
    { uuid: 'remove-1', message: { content: 'secret' } },
    { uuid: 'remove-child', parentUuid: 'remove-1', message: { content: 'answer' } },
    { uuid: 'keep-2', parentUuid: 'keep-1', message: { content: 'secret' } },
  ];
  const plan = planStructuredOmission(`${rows.map(JSON.stringify).join('\n')}\n`, ['remove-1']);
  assert.deepEqual(plan.survivorIds, ['keep-1', 'keep-2']);
  assert.deepEqual(plan.omittedIds.sort(), ['remove-1', 'remove-child']);
  assert.doesNotMatch(plan.output, /remove-1|remove-child/);
});

test('file rewrite is atomic, restrictive, and leaves no plaintext backup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-purge-jsonl-'));
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, '{"uuid":"a"}\n{"uuid":"b","parentUuid":"a"}\n{"uuid":"c"}\n', { mode: 0o600 });
  const result = await rewriteJsonlOmitting(file, ['a']);
  assert.deepEqual(result, { omitted: 2, dependentOmitted: 1, survivorCount: 1 });
  assert.equal(fs.readFileSync(file, 'utf8'), '{"uuid":"c"}\n');
  assert.deepEqual(fs.readdirSync(dir), ['session.jsonl']);
  fs.rmSync(dir, { recursive: true, force: true });
});
