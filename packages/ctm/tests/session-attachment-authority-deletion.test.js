'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');

function javascriptFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...javascriptFiles(target));
    else if (entry.isFile() && entry.name.endsWith('.js')) files.push(target);
  }
  return files;
}

test('legacy socket-owned subscription authority is physically absent from production', () => {
  assert.equal(fs.existsSync(path.join(root, 'lib', 'ws', 'subscription.js')), false);
  const productionFiles = [path.join(root, 'server.js'), ...javascriptFiles(path.join(root, 'lib'))];
  const forbidden = [
    ['subscribedSessions', /\bsubscribedSessions\b/],
    ['legacy subscription import', /ws\/subscription/],
    ['legacy authority ports', /\blegacy(?:Connect|IsSubscribed|SubscribeOnCreate)\b/],
  ];
  const violations = [];
  for (const file of productionFiles) {
    const source = fs.readFileSync(file, 'utf8');
    for (const [label, pattern] of forbidden) {
      if (pattern.test(source)) violations.push({ file: path.relative(root, file), label });
    }
  }
  assert.deepEqual(violations, []);
});
