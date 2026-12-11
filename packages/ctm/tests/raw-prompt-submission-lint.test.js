'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(target);
    return /\.(?:js|html)$/.test(entry.name) ? [target] : [];
  });
}

test('composed prompts cannot reintroduce the raw text then timed Enter recipe', () => {
  const root = path.join(__dirname, '..', 'public');
  const violations = [];
  for (const file of sourceFiles(root)) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const window = lines.slice(index, index + 6).join('\n');
      if (/type:\s*['"]input['"]/.test(window) && /setTimeout\s*\(/.test(window) && /data:\s*['"]\\r['"]/.test(window)) {
        violations.push(`${path.relative(root, file)}:${index + 1}`);
      }
    }
  }
  assert.deepEqual(violations, [], `Raw prompt submission recipes found:\n${violations.join('\n')}`);
});
