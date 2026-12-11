'use strict';

// Mirror-drift meta-test.
//
// protocol/messages.js and public/js/protocol.js each embed the SAME
// generated MESSAGE_TABLE block (written by bin/generate-protocol-table.js
// from protocol/message-table.json). This test extracts the GENERATED block
// text from both files and asserts byte-identity — a hand-edit to either
// copy that the other doesn't share is exactly the drift this guards
// against.
//
// META-TEST: also proves the check is not a tautology by mutating one
// copy in an isolated temp dir and confirming the SAME comparison logic
// then reports a mismatch.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');
const SERVER_MODULE_PATH = path.join(ROOT, 'protocol', 'messages-table.js');
const CLIENT_MODULE_PATH = path.join(ROOT, 'public', 'js', 'protocol.js');
const BEGIN_MARK = '/* GENERATED:BEGIN -- run `node bin/generate-protocol-table.js` to regenerate; do not hand-edit */';
const END_MARK = '/* GENERATED:END */';

function extractGeneratedBlock(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  const beginIdx = text.indexOf(BEGIN_MARK);
  const endIdx = text.indexOf(END_MARK);
  assert.ok(beginIdx !== -1 && endIdx !== -1, `${filePath}: missing GENERATED markers`);
  return text.slice(beginIdx, endIdx + END_MARK.length);
}

test('protocol/messages.js and public/js/protocol.js GENERATED blocks are byte-identical', () => {
  const serverBlock = extractGeneratedBlock(SERVER_MODULE_PATH);
  const clientBlock = extractGeneratedBlock(CLIENT_MODULE_PATH);
  assert.equal(serverBlock, clientBlock, 'run `node bin/generate-protocol-table.js` to re-sync both copies from protocol/message-table.json');
});

test('META: an introduced drift between the two copies IS caught by this check', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'protocol-mirror-drift-meta-'));
  try {
    const a = path.join(tmpDir, 'a.js');
    const b = path.join(tmpDir, 'b.js');
    const block = `${BEGIN_MARK}\nconst MESSAGE_TABLE = { "x": { "direction": "c2s" } };\n${END_MARK}`;
    fs.writeFileSync(a, `// header\n${block}\n// footer\n`);
    // A hand-edited SECOND copy that added a field the generator wouldn't produce this way.
    const driftedBlock = `${BEGIN_MARK}\nconst MESSAGE_TABLE = { "x": { "direction": "s2c" } };\n${END_MARK}`;
    fs.writeFileSync(b, `// header\n${driftedBlock}\n// footer\n`);
    const blockA = extractGeneratedBlock(a);
    const blockB = extractGeneratedBlock(b);
    assert.notEqual(blockA, blockB, 'the meta-test fixture itself must actually differ, or this proves nothing');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
