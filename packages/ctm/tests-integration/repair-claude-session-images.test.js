const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { repairFile } = require('../scripts/repair-claude-session-images');

test('repairFile strips invalid Anthropic image source metadata without requiring resize', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-repair-images-test-'));
  const file = path.join(dir, 'session.jsonl');
  const base64Pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lb9X5wAAAABJRU5ErkJggg==';
  const row = {
    type: 'user',
    message: {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'toolu_test',
        content: [{
          type: 'image',
          source: {
            type: 'base64',
            media_type: 'image/png',
            data: base64Pixel,
            originalSize: 12345,
            ctmResized: { maxLongEdge: 2000 },
          },
        }],
      }],
    },
  };
  fs.writeFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');

  const result = repairFile(file, { dryRun: false, maxLongEdge: 2000 });

  assert.equal(result.repairs.length, 1);
  assert.deepEqual(result.repairs[0].scrubbedKeys, ['originalSize', 'ctmResized']);

  const repaired = JSON.parse(fs.readFileSync(file, 'utf8').trim());
  const source = repaired.message.content[0].content[0].source;
  assert.deepEqual(Object.keys(source).sort(), ['data', 'media_type', 'type']);
  assert.equal(source.data, base64Pixel);
  assert.equal(source.media_type, 'image/png');
});
