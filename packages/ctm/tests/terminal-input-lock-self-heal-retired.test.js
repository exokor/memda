'use strict';

// `_terminalInputLockSelfHealEnabled` (runtime-13.js) had 0 callers -- dead code left over from
// a retired self-heal path. Source pin: it must not exist anywhere under public/, including the
// dashboard function-order compatibility manifest that once named it.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const publicDir = path.join(root, 'public');

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'vendor') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(js|html|json)$/.test(entry.name)) out.push(full);
  }
  return out;
}

test('_terminalInputLockSelfHealEnabled no longer exists anywhere under public/', () => {
  const files = walk(publicDir, []);
  const hits = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    if (text.includes('_terminalInputLockSelfHealEnabled')) hits.push(path.relative(root, file));
  }
  assert.deepEqual(hits, [], `dead symbol still referenced in: ${hits.join(', ')}`);
});
